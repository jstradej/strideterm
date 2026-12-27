<template>
  <Teleport to="body">
    <dialog ref="dialog" class="fc-conflicts" aria-label="Existing files" @cancel.prevent="finish()" @keydown.stop>
      <p class="eyebrow">Existing files</p>
      <h2>{{ op === "copy" ? "Copy" : "Move" }} {{ total }} {{ total === 1 ? "item" : "items" }}</h2>
      <p class="fc-conflicts__route">{{ route }}</p>
      <p v-if="op === 'copy'">
        <strong>Keep both</strong> creates a numbered copy. <strong>Skip</strong> leaves the existing file unchanged.
      </p>
      <p v-else>These names already exist and will be skipped. Use Copy to keep both versions.</p>
      <ul>
        <li v-for="item in collisions" :key="item.relativePath">
          <span>{{ item.name }}</span>
          <CustomSelect
            v-if="op === 'copy'"
            v-model="choices[item.relativePath]"
            title="Keep both creates a numbered copy. Skip leaves the destination unchanged."
            :aria-label="'Action for ' + item.name"
            :options="[
              { value: 'keep', label: 'Keep both' },
              { value: 'skip', label: 'Skip' },
            ]"
          />
          <span v-else>Skip</span>
        </li>
      </ul>
      <footer>
        <button
          class="button button--ghost"
          type="button"
          :autofocus="op === 'move'"
          title="Cancel the entire transfer (Esc)"
          @click="finish()"
        >
          Cancel
        </button>
        <button
          class="button"
          type="button"
          :autofocus="op === 'copy'"
          :disabled="!count"
          title="Transfer the chosen items without replacing existing files"
          @click="finish(skipped)"
        >
          {{ op === "copy" ? "Copy" : "Move" }} {{ count }}
        </button>
      </footer>
    </dialog>
  </Teleport>
</template>

<script setup lang="ts">
import CustomSelect from "../../common/CustomSelect.vue";
import { computed, nextTick, onBeforeUnmount, ref } from "vue";
import type { CommanderEntry } from "./commander-helpers.js";

const dialog = ref<HTMLDialogElement | null>(null);
const op = ref<"copy" | "move">("copy");
const route = ref("");
const total = ref(0);
const collisions = ref<CommanderEntry[]>([]);
const choices = ref<Record<string, string>>({});
const skipped = computed(() =>
  collisions.value.filter((entry) => choices.value[entry.relativePath] === "skip").map((entry) => entry.relativePath),
);
const count = computed(() => total.value - skipped.value.length);
let resolveChoice: ((_paths: string[] | null) => void) | undefined;

async function choose(action: "copy" | "move", label: string, entries: CommanderEntry[], existing: CommanderEntry[]) {
  op.value = action;
  route.value = label;
  total.value = entries.length;
  collisions.value = existing;
  choices.value = Object.fromEntries(
    existing.map((entry) => [entry.relativePath, action === "copy" ? "keep" : "skip"]),
  );
  // showModal chooses focus synchronously, so render the current action and count first.
  await nextTick();
  if (!dialog.value) return null;
  dialog.value.showModal();
  return new Promise<string[] | null>((resolve) => {
    resolveChoice = resolve;
  });
}

function finish(paths: string[] | null = null) {
  dialog.value?.close();
  resolveChoice?.(paths);
  resolveChoice = undefined;
}
onBeforeUnmount(() => {
  if (resolveChoice) finish();
});
defineExpose({ choose });
</script>

<style scoped>
.fc-conflicts {
  color: var(--text);
  background: var(--surface-dialog);
  border: 1px solid var(--border);
  border-radius: 4px;
  box-shadow: var(--shadow);
  padding: 20px;
  margin: auto;
  width: min(520px, 94vw);
  overflow-wrap: anywhere;
  font-size: 13px;
}
.fc-conflicts::backdrop {
  background: rgb(0 0 0 / 55%);
}
h2 {
  font-size: 24px;
}
p {
  line-height: 1.5;
}
.fc-conflicts__route {
  margin: 14px 0;
  white-space: pre-wrap;
}
ul {
  margin: 12px 0 0;
  max-height: 40vh;
  overflow: auto;
  padding: 0;
}
li {
  display: grid;
  grid-template-columns: minmax(0, 1fr) max-content;
  --cs-width: 9em;
  align-items: center;
  gap: 12px;
  line-height: 1.5;
  padding: 6px 0;
  border-top: 1px solid var(--border);
}
footer {
  display: flex;
  gap: 6px;
  justify-content: flex-end;
  margin-top: 18px;
}
</style>
