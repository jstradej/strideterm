<template>
  <div class="dialog ssh-key-generate">
    <SshEditorHeader
      title="Generate Key"
      :embedded="embedded"
      :back-label="backLabel"
      :disabled="busy"
      @back="requestClose"
    />

    <div class="form-group" :class="{ 'form-group--embedded': embedded }">
      <label
        >Key type
        <HelpTooltip
          text="All three types are considered secure today, and none of them resists a future quantum computer. They differ in how easily something can go wrong and in which servers accept them. Use Ed25519 unless a server refuses it."
          label="Key type help"
      /></label>
      <CustomSelect v-model="form.kind" :options="kindOptions" aria-label="Key type" />
      <p class="key-type-hint" data-testid="key-type-hint" aria-live="polite">{{ kindHint }}</p>

      <label
        >Comment / label
        <HelpTooltip
          text="A recognizable name stored with the key, such as your device name. It does not affect server access."
          label="Key label help"
      /></label>
      <input v-model="form.comment" type="text" class="input" placeholder="e.g. user@laptop" />

      <label
        >Key passphrase (optional)
        <HelpTooltip
          text="Protects the generated private key with a passphrase. This is not your server account password. If provided, strIDEterm saves it with the key under your chosen storage policy, so you usually will not be asked on each connection."
          label="Generated key passphrase help"
      /></label>
      <input v-model="form.passphrase" type="password" class="input" />
    </div>

    <footer class="dialog__footer dialog__footer--end">
      <p v-if="error" class="error-msg" role="alert">{{ error }}</p>
      <button v-if="!embedded" type="button" class="button button--ghost" :disabled="busy" @click="requestClose">
        Cancel
      </button>
      <button
        type="button"
        class="button"
        title="Generate and save this private key in the strIDEterm credential store."
        :disabled="busy"
        @click="generate"
      >
        {{ busy ? "Generating…" : "Generate" }}
      </button>
    </footer>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, reactive } from "vue";
import { useSshStore } from "../../stores/ssh.js";
import { useAppStore } from "../../stores/app.js";
import CustomSelect from "../common/CustomSelect.vue";
import SshEditorHeader from "./SshEditorHeader.vue";
import HelpTooltip from "../common/HelpTooltip.vue";

const props = withDefaults(
  defineProps<{ onGenerated?: (_key: unknown) => void; backLabel?: string; embedded?: boolean }>(),
  {
    backLabel: "Back to keys",
    embedded: false,
  },
);
const { embedded, backLabel } = props;

const emit = defineEmits<{ cancel: [] }>();
const sshStore = useSshStore();
const appStore = useAppStore();
const busy = ref(false);
const confirmingDiscard = ref(false);
const error = ref("");

const form = reactive({
  kind: "ed25519",
  comment: "",
  passphrase: "",
});
const initialDraft = JSON.stringify(form);
async function requestClose() {
  if (busy.value || confirmingDiscard.value) return;
  if (JSON.stringify(form) !== initialDraft) {
    confirmingDiscard.value = true;
    try {
      const discard = await appStore.confirmInApp({
        title: "Discard SSH key generation?",
        message: "Your key type, label and passphrase have not been used to create a key.",
        confirmLabel: "Discard changes",
        cancelLabel: "Keep editing",
        danger: true,
      });
      if (!discard) return;
    } finally {
      confirmingDiscard.value = false;
    }
  }
  emit("cancel");
}
defineExpose({ requestClose });

// Safest first.
const kindOptions = [
  {
    value: "ed25519",
    label: "Ed25519 – safest, recommended",
    hint: "About 128-bit security with small, fast keys. Signing needs no random numbers, so a weak generator cannot leak the key. Works with OpenSSH 6.5 (2014) and newer.",
  },
  {
    value: "ecdsa",
    label: "ECDSA – secure, second choice",
    hint: "About 128-bit security (P-256), like Ed25519. Many implementations need a fresh random number for every signature, and a faulty generator can reveal the private key. Use it when a server does not accept Ed25519.",
  },
  {
    value: "rsa",
    label: "RSA – secure, for older servers",
    hint: "Secure at the key lengths used today, but the keys are much larger and signing is slower. Almost every server accepts it, so use it when the other two do not work.",
  },
];
const kindHint = computed(() => kindOptions.find((option) => option.value === form.kind)?.hint);

async function generate() {
  busy.value = true;
  error.value = "";
  try {
    const result = await sshStore.generateKey({
      kind: form.kind,
      comment: form.comment,
      passphrase: form.passphrase,
    });
    form.passphrase = "";
    props.onGenerated?.(result);
    emit("cancel");
  } catch (e) {
    error.value = (e as Error).message || "Failed to generate key.";
  } finally {
    busy.value = false;
  }
}
</script>

<style scoped>
.ssh-key-generate {
  width: min(400px, 100%);
  display: flex;
  flex-direction: column;
}
.form-group {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  scrollbar-gutter: stable;
  display: flex;
  flex-direction: column;
  gap: 12px;
  margin-bottom: 0;
}
.form-group--embedded {
  overflow: visible;
  scrollbar-gutter: auto;
  gap: 4px;
}
.form-group--embedded label:not(:first-child) {
  margin-top: 10px;
}
.dialog__footer {
  flex-wrap: wrap;
  flex-shrink: 0;
  margin-top: 12px;
  padding-top: 12px;
  border-top: 1px solid var(--border);
}
label {
  /* The global label is a grid, which would put the help button on a line of its own. */
  display: block;
  font-size: 13px;
  font-weight: 600;
  color: var(--text);
}
.key-type-hint {
  margin: 0;
  color: var(--muted);
  font-size: 12px;
  line-height: 1.45;
}
.input {
  background: rgba(var(--tint), 0.05);
  border: 1px solid var(--border);
  color: var(--text);
  padding: 8px;
  border-radius: 4px;
}
.error-msg {
  color: var(--danger);
  font-size: 13px;
  margin-right: auto;
  overflow-wrap: anywhere;
}
</style>
