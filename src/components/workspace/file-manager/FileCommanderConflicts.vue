<template>
  <Teleport to="body">
    <dialog ref="dialog" class="fc-conflicts" aria-label="Existing files" @cancel.prevent="finish()" @keydown.stop>
      <h3>{{ op === "copy" ? "Copy" : "Move" }} · {{ total }} {{ total === 1 ? "item" : "items" }}</h3>
      <p>{{ route }}</p>
      <p>
        {{
          op === "copy"
            ? "These names already exist. Keep both to create numbered copies, or skip individual items."
            : "These names already exist and will be skipped. Use Copy to keep both versions."
        }}
      </p>
      <ul>
        <li v-for="item in collisions" :key="item.relativePath">
          <span>{{ item.name }}</span>
          <select
            v-if="op === 'copy'"
            v-model="choices[item.relativePath]"
            title="Keep both creates a numbered copy. Skip leaves the destination unchanged."
            :aria-label="'Action for ' + item.name"
          >
            <option value="keep">Keep both</option>
            <option value="skip">Skip</option>
          </select>
          <span v-else>Skip</span>
        </li>
      </ul>
      <footer>
        <button
          class="button button--ghost"
          type="button"
          autofocus
          title="Cancel the entire transfer (Esc)"
          @click="finish()"
        >
          Cancel
        </button>
        <button
          class="button"
          type="button"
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
import { computed, onBeforeUnmount, ref } from "vue";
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

function choose(action: "copy" | "move", label: string, entries: CommanderEntry[], existing: CommanderEntry[]) {
  op.value = action;
  route.value = label;
  total.value = entries.length;
  collisions.value = existing;
  choices.value = Object.fromEntries(
    existing.map((entry) => [entry.relativePath, action === "copy" ? "keep" : "skip"]),
  );
  if (!dialog.value) return Promise.resolve(null);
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
  background: var(--panel);
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 18px;
  margin: auto;
  width: min(440px, 94vw);
  overflow-wrap: anywhere;
  font-size: 13px;
}
.fc-conflicts::backdrop {
  background: rgb(0 0 0 / 55%);
}
p {
  margin: 10px 0;
}
ul {
  max-height: 40vh;
  overflow: auto;
  padding: 0;
}
li,
footer {
  display: flex;
  align-items: center;
  gap: 12px;
}
li {
  justify-content: space-between;
  padding: 6px 0;
  border-top: 1px solid var(--border);
}
select {
  background: var(--bg);
  color: var(--text);
  border: 1px solid var(--border);
  padding: 4px;
}
footer {
  justify-content: flex-end;
  margin-top: 12px;
}
</style>
