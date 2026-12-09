<template>
  <div class="git-operation-actions">
    <button
      v-if="discard"
      type="button"
      class="button button--ghost"
      :disabled="busy"
      title="Forget the unfinished creation attempt, after you checked on GitHub that no pull request was created"
      @click="clearRecord"
    >
      {{ busy ? "Updating…" : "I checked GitHub: allow creating the PR again" }}
    </button>
    <p v-else class="git-card__hint">You can allow creating the pull request again from the desktop app.</p>
    <p v-if="error" class="git-card__hint git-card__hint--warning" role="alert">{{ error }}</p>
  </div>
</template>

<script setup lang="ts">
import { ref } from "vue";
import { userFacingMessage } from "../../../lib/error-message.js";

const props = defineProps<{ operationId: string; discard?: (id: string) => Promise<boolean> }>();
const emit = defineEmits<{ cleared: [] }>();
const busy = ref(false);
const error = ref("");

async function clearRecord() {
  if (!props.discard || busy.value) return;
  busy.value = true;
  error.value = "";
  try {
    if (await props.discard(props.operationId)) emit("cleared");
    else
      error.value = "Could not allow creating the pull request again. Check the current pull request status on GitHub.";
  } catch (cause) {
    error.value = userFacingMessage(cause, "Could not clear the creation record.");
  } finally {
    busy.value = false;
  }
}
</script>
