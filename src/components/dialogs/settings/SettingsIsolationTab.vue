<template>
  <div class="settings-fields">
    <div class="settings-check">
      <label class="settings-check__row">
        <input v-model="form.isolateNewWorkspaces" type="checkbox" data-testid="isolate-new-workspaces" />
        <span>Run agents of new workspaces in isolation</span>
      </label>
      <small class="settings-check__help"
        >Sets the starting value of <strong>Work in isolation</strong> when you create a workspace.</small
      >
    </div>
    <aside class="settings-hint">
      <h2>Existing workspaces</h2>
      <p>
        Open the workspace settings and turn on <strong>Work in isolation</strong>. Restart any running agent tabs to
        apply the change.
      </p>
      <p>Shell tabs have their own <strong>Run this shell isolated</strong> option.</p>
    </aside>
  </div>
</template>

<script setup lang="ts">
import { useSettingsForm } from "./settings-form.js";
const form = useSettingsForm();
</script>
