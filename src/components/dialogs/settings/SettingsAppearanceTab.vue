<template>
  <div class="settings-fields">
    <div>
      <h2 class="settings-section-heading">Theme</h2>
      <div class="theme-control" role="group" aria-label="Color theme">
        <button
          v-for="theme in themes"
          :key="theme"
          type="button"
          :class="['button', 'theme-control__option', form.theme === theme ? 'button--active' : 'button--ghost']"
          :aria-pressed="form.theme === theme"
          :title="themeTitle(theme)"
          @click="form.theme = theme"
        >
          <svg
            v-if="theme === 'dark'"
            class="theme-control__icon"
            viewBox="0 0 20 20"
            aria-hidden="true"
            focusable="false"
          >
            <path d="M16.5 12.4A7 7 0 0 1 7.6 3.5 7 7 0 1 0 16.5 12.4Z" />
          </svg>
          <svg
            v-else-if="theme === 'light'"
            class="theme-control__icon"
            viewBox="0 0 20 20"
            aria-hidden="true"
            focusable="false"
          >
            <circle cx="10" cy="10" r="3.5" />
            <path d="M10 1.5v2m0 13v2m8.5-8.5h-2m-13 0h-2m14.5-6-1.4 1.4m-9.2 9.2L3 16m13 0-1.4-1.4M4.4 4.4 3 3" />
          </svg>
          <svg v-else class="theme-control__icon" viewBox="0 0 20 20" aria-hidden="true" focusable="false">
            <rect x="2" y="3" width="16" height="11" rx="1.5" />
            <path d="M7 17h6m-3-3v3" />
          </svg>
          <span>{{ themeLabel(theme) }}</span>
        </button>
      </div>
    </div>

    <div>
      <h2 class="settings-section-heading">Palette</h2>
      <div class="theme-control" role="group" aria-label="Color palette">
        <button
          v-for="palette in PALETTES"
          :key="palette"
          type="button"
          :class="['button', 'theme-control__option', form.palette === palette ? 'button--active' : 'button--ghost']"
          :aria-pressed="form.palette === palette"
          :title="`${PALETTE_LABELS[palette]} palette, in both the dark and the light theme. Terminals keep their own neutral colours.`"
          :data-palette-option="palette"
          @click="form.palette = palette"
        >
          <span class="palette-swatch" :class="`palette-swatch--${palette}`" aria-hidden="true">
            <span></span><span></span><span></span>
          </span>
          <span>{{ PALETTE_LABELS[palette] }}</span>
        </button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { PALETTES, PALETTE_LABELS } from "../../../app/appearance.js";
import { useSettingsForm } from "./settings-form.js";
const form = useSettingsForm();
const themes = ["dark", "light", "system"];
function themeLabel(theme: string): string {
  return theme === "dark" ? "Dark" : theme === "light" ? "Light" : "System";
}

function themeTitle(theme: string): string {
  if (theme === "system") return "Follow the operating system appearance.";
  return `Use the ${theme} appearance for the app — including the sidebar, dialogs, terminal colours, and title bar.`;
}
</script>

<style scoped>
.theme-control {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  width: max-content;
  max-width: 100%;
  padding: 4px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: rgba(var(--tint), 0.035);
}

@media (max-width: 520px) {
  .theme-control {
    width: 100%;
  }

  .theme-control__option {
    flex: 1 1 110px;
    min-width: 0;
  }
}

.theme-control__option {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-width: 84px;
  padding: 6px 10px;
}

/* Fixed swatches: what each palette looks like in its dark variant, whatever is applied right now. */
.palette-swatch {
  display: inline-flex;
  overflow: hidden;
  border: 1px solid rgba(var(--tint), 0.18);
  border-radius: 3px;
}
.palette-swatch > span {
  width: 6px;
  height: 14px;
}
.palette-swatch--default > span:nth-child(1) {
  background: #1e1e23;
}
.palette-swatch--default > span:nth-child(2) {
  background: #25252b;
}
.palette-swatch--default > span:nth-child(3) {
  background: #ffa424;
}
.palette-swatch--soft > span:nth-child(1) {
  background: #2b2c31;
}
.palette-swatch--soft > span:nth-child(2) {
  background: #c9ccd2;
}
.palette-swatch--soft > span:nth-child(3) {
  background: #ffa424;
}
.palette-swatch--autumn > span:nth-child(1) {
  background: #241b15;
}
.palette-swatch--autumn > span:nth-child(2) {
  background: #33261d;
}
.palette-swatch--autumn > span:nth-child(3) {
  background: #e2793a;
}
.palette-swatch--winter > span:nth-child(1) {
  background: #18202a;
}
.palette-swatch--winter > span:nth-child(2) {
  background: #222c38;
}
.palette-swatch--winter > span:nth-child(3) {
  background: #74b9ec;
}
.palette-swatch--forest > span:nth-child(1) {
  background: #18211b;
}
.palette-swatch--forest > span:nth-child(2) {
  background: #212d24;
}
.palette-swatch--forest > span:nth-child(3) {
  background: #93c26d;
}

.theme-control__icon {
  width: 16px;
  height: 16px;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.6;
  stroke-linecap: round;
  stroke-linejoin: round;
}
</style>
