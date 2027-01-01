<template>
  <div class="dialog">
    <div class="dialog__header">
      <div>
        <p class="eyebrow">strIDEterm</p>
        <h2>Help &amp; Keyboard Shortcuts</h2>
      </div>
      <button type="button" class="button button--ghost" @click="emit('close')">Close</button>
    </div>
    <div class="form" style="margin-top: 14px">
      <article
        style="border: 1px solid var(--border); border-radius: 4px; padding: 12px; background: rgba(var(--tint), 0.03)"
      >
        <h3 style="margin-bottom: 8px">Getting Started</h3>
        <p style="color: var(--muted); font-size: 13px; line-height: 1.6">
          <strong>strIDEterm</strong> is a multi-workspace terminal hub. Add workspaces via the
          <strong>+</strong> button in the sidebar, organize them with <strong>Profiles</strong>, and use split layouts
          to view multiple terminals side by side.
        </p>
      </article>
      <article
        style="border: 1px solid var(--border); border-radius: 4px; padding: 12px; background: rgba(var(--tint), 0.03)"
      >
        <h3 style="margin-bottom: 8px">Keyboard Shortcuts</h3>
        <dl style="display: grid; grid-template-columns: auto 1fr; gap: 6px 16px; font-size: 13px">
          <dt style="color: var(--accent); font-weight: 700">Ctrl/Cmd + N</dt>
          <dd style="color: var(--muted)">New workspace</dd>
          <dt style="color: var(--accent); font-weight: 700">Ctrl twice</dt>
          <dd style="color: var(--muted)">
            Open Sessions with running terminals first and finished results awaiting review just below. Use ↑ or ↓ and
            Enter to open a tab. Press → or tap the eye to preview terminal text. Return with ← or Esc. Recently viewed
            lists your last ten tabs. Press ← with an empty search to return to the previous tab, even in another
            workspace. Type to search all sessions or press Tab to filter. Shift+Tab switches to project files and
            connected issue trackers. In Files, press ↓ on an empty list to browse, or → to complete a path and enter
            line:column.
          </dd>
          <dt style="color: var(--accent); font-weight: 700">Ctrl/Cmd + R</dt>
          <dd style="color: var(--muted)">Restart active terminal or refresh Commander panels</dd>
          <dt style="color: var(--accent); font-weight: 700">Ctrl/Cmd + Shift + H</dt>
          <dd style="color: var(--muted)">Open the dashboard, or return to the workspace</dd>
          <dt style="color: var(--accent); font-weight: 700">Ctrl/Cmd + Shift + J</dt>
          <dd style="color: var(--muted)">Open Commander on desktop</dd>
          <dt style="color: var(--accent); font-weight: 700">Ctrl/Cmd + Alt + J</dt>
          <dd style="color: var(--muted)">Open Commander in a new local window</dd>
          <dt style="color: var(--accent); font-weight: 700">F2 – F8</dt>
          <dd style="color: var(--muted)">Commander · Rename, view, edit, copy, move, new folder, delete</dd>
          <template v-if="macKeyboard">
            <dt style="color: var(--accent); font-weight: 700">⌘↑ / ⌘↓ / ⌘Y</dt>
            <dd style="color: var(--muted)">Commander · Parent folder, open item, Quick View</dd>
            <dt style="color: var(--accent); font-weight: 700">⇧⌘N</dt>
            <dd style="color: var(--muted)">New folder in Commander, new window elsewhere on desktop</dd>
            <dt style="color: var(--accent); font-weight: 700">⌘C → ⌘V / ⌥⌘V</dt>
            <dd style="color: var(--muted)">
              Commander · Copy selection, then paste or move in the destination folder
            </dd>
          </template>
          <dt style="color: var(--accent); font-weight: 700">Shift + F4 / F6</dt>
          <dd style="color: var(--muted)">New file / rename</dd>
          <dt style="color: var(--accent); font-weight: 700">Ctrl + F3 – F6</dt>
          <dd style="color: var(--muted)">Sort by name, extension, date or size</dd>
          <dt style="color: var(--accent); font-weight: 700">+ / − / *</dt>
          <dd style="color: var(--muted)">Select by mask, deselect by mask or invert marks</dd>
          <dt style="color: var(--accent); font-weight: 700">F3 / F4 on images</dt>
          <dd style="color: var(--muted)">Quick preview / annotate and save or copy a PNG</dd>
          <dt style="color: var(--accent); font-weight: 700">Terminal images</dt>
          <dd style="color: var(--muted)">
            Click or tap an image. Use ← and → to browse, + and − to zoom, 0 to fit, 1 for actual size and Esc to close.
            Drag to pan or use Shift with the arrow keys. Use Ctrl/Cmd+C to copy and Ctrl/Cmd+S to save a PNG when
            available.
          </dd>
          <dt style="color: var(--accent); font-weight: 700">Ctrl/Cmd + F</dt>
          <dd style="color: var(--muted)">Find text in the terminal scrollback (per-pane search bar)</dd>
          <dt style="color: var(--accent); font-weight: 700">Ctrl + 1-9</dt>
          <dd style="color: var(--muted)">Switch to workspace 1-9</dd>
          <dt style="color: var(--accent); font-weight: 700">Ctrl + PageDown/PageUp</dt>
          <dd style="color: var(--muted)">Next / previous tab</dd>
          <dt style="color: var(--accent); font-weight: 700">Ctrl + Shift + PageDown/PageUp</dt>
          <dd style="color: var(--muted)">Next / previous workspace (cycles starred workspaces if any)</dd>
        </dl>
      </article>
      <article
        style="border: 1px solid var(--border); border-radius: 4px; padding: 12px; background: rgba(var(--tint), 0.03)"
      >
        <h3 style="margin-bottom: 8px">Features</h3>
        <ul style="color: var(--muted); font-size: 13px; line-height: 1.8; padding-left: 18px; margin: 0">
          <li>
            <strong>Workspaces</strong> &mdash; Each workspace has its own terminal tabs, working directory, and
            Git/Docker integration.
          </li>
          <li>
            <strong>Profiles</strong> &mdash; Group workspaces into profiles to quickly switch between different setups.
          </li>
          <li>
            <strong>Split Layouts</strong> &mdash; View multiple terminals side by side (right-click tab or use Split
            button).
          </li>
          <li>
            <strong>Docker Manager</strong> &mdash; Manage containers, attach shells, stream logs from Docker
            workspaces.
          </li>
          <li><strong>Git Integration</strong> &mdash; Branch info, dirty count, commit log, and Lazygit support.</li>
          <li>
            <strong>Remote Access</strong> &mdash; Access your workspace from any device on the LAN or via Cloudflare
            tunnel.
          </li>
          <li>
            <strong>Plugins</strong> &mdash; Extend functionality with plugins in the <code>plugins/</code> directory.
          </li>
          <li>
            <strong>Drag &amp; Drop</strong> &mdash; Reorder tabs by dragging, move workspaces up/down with arrow
            buttons.
          </li>
        </ul>
      </article>
      <article
        style="border: 1px solid var(--border); border-radius: 4px; padding: 12px; background: rgba(var(--tint), 0.03)"
      >
        <h3 style="margin-bottom: 8px">Configuration</h3>
        <p style="color: var(--muted); font-size: 13px; line-height: 1.6">
          All configuration is stored in <code>~/.strideterm/</code>. The main state file is
          <code>strideterm-state.json</code>. Plugins are loaded from the <code>plugins/</code> subdirectory within your
          config folder.
        </p>
      </article>
    </div>
  </div>
</template>

<script setup lang="ts">
import { macKeyboard } from "../workspace/file-manager/file-shortcuts.js";
const emit = defineEmits<{
  close: [];
}>();
</script>
