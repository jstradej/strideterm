<template>
  <Combobox
    :model-value="modelValue"
    :options="options"
    :placeholder="placeholder"
    :aria-label="ariaLabel"
    toggle-label="Show repositories"
    :disabled="disabled"
    :loading="loading"
    loading-text="Loading repositories…"
    :status-text="failed ? 'Could not load repositories — type owner/repo' : ''"
    empty-text=""
    :auto-activate="false"
    :max-rows="100"
    @open="load"
    @update:model-value="emit('update:modelValue', $event)"
    @commit="(value: string) => emit('commit', value)"
  />
</template>

<script setup lang="ts">
import { ref, watch } from "vue";
import Combobox from "./Combobox.vue";
import type { ComboboxOption } from "./combobox-options.js";
import { loadGitHubRepositoryOptions } from "./combobox-options.js";
import { useAppStore } from "../../stores/app.js";
import { rlog } from "../../lib/renderer-log.js";

/**
 * An owner/repo field that suggests the repositories of a GitHub connection.
 * The list loads on the first open and only helps: free text always works,
 * because the account's filters or org membership can hide a repository.
 */
interface Props {
  modelValue?: string;
  connectionId?: string;
  placeholder?: string;
  ariaLabel?: string;
  disabled?: boolean;
  /** Declared so `v-model.trim` (applied by Vue on emit) does not fall through to the input as an attribute. */
  modelModifiers?: Record<string, boolean>;
}

const props = withDefaults(defineProps<Props>(), {
  modelValue: "",
  connectionId: "",
  placeholder: "owner/repo",
  ariaLabel: "",
  disabled: false,
});

const emit = defineEmits<{
  "update:modelValue": [value: string];
  /** Picked a repository, pressed Enter, or left the field with a changed value. */
  commit: [value: string];
}>();

const appStore = useAppStore();
const options = ref<ComboboxOption[]>([]);
const loading = ref(false);
const failed = ref(false);
let loadedFor = "";

async function load(): Promise<void> {
  const connectionId = props.connectionId;
  if (!connectionId || loadedFor === connectionId || loading.value) return;
  const list = appStore.getApi()?.githubQuickFixListRepos;
  if (!list) return;
  const request = loadGitHubRepositoryOptions(connectionId, list);
  loading.value = true;
  failed.value = false;
  try {
    const result = await request;
    if (connectionId !== props.connectionId) return;
    options.value = result;
    loadedFor = connectionId;
  } catch (error) {
    if (connectionId !== props.connectionId) return;
    // A background read that only assists the field: the field stays usable, so no toast.
    failed.value = true;
    rlog("warn", "[github] Could not load repositories for the repository field", {
      connectionId,
      message: error instanceof Error ? error.message : String(error),
    });
  } finally {
    if (connectionId === props.connectionId) loading.value = false;
  }
}

watch(
  () => props.connectionId,
  () => {
    options.value = [];
    loading.value = false;
    failed.value = false;
    loadedFor = "";
  },
);
</script>
