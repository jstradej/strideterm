<template>
  <section class="browser-feedback" data-testid="browser-feedback">
    <header class="browser-feedback__heading">
      <strong>Page feedback</strong>
      <button type="button" class="button button--ghost" aria-label="Cancel page feedback" @click="cancel">
        Cancel
      </button>
    </header>
    <p v-if="error" class="browser-feedback__error" role="alert">{{ error }}</p>
    <p v-else-if="!selection" class="browser-feedback__hint">
      Click one page element to capture it. Escape cancels. Form fields cannot be picked.
    </p>
    <template v-else>
      <img
        v-if="screenshot"
        class="browser-feedback__preview"
        :src="screenshot"
        alt="Cropped preview of the selected page element"
      />

      <label class="browser-feedback__field">CSS selector <input :value="selection.selector" readonly /></label>
      <label class="browser-feedback__field">Element HTML <textarea :value="selection.html" readonly rows="4" /></label>
      <label class="browser-feedback__field"
        >Instruction <textarea v-model="instruction" rows="3" maxlength="500" autofocus />
      </label>
      <label v-if="targets.length" class="browser-feedback__field"
        >Agent tab
        <CustomSelect
          v-model="targetId"
          :disabled="busy"
          aria-label="Agent tab"
          placeholder="Choose an agent tab"
          :options="targets.map((t) => ({ value: t.id, label: t.label }))"
        />
      </label>
      <p v-else>Start a local agent tab in this workspace outside the sandbox to insert feedback.</p>
      <small
        >Check the crop for private information. The screenshot and instructions with page data will be saved in
        Attachments. Review the draft in the terminal before pressing Enter.</small
      >
      <button
        type="button"
        class="button"
        :disabled="busy || !screenshot || !instruction.trim() || !hasTarget"
        @click="confirm"
      >
        {{ busy ? "Saving…" : "Insert into agent tab" }}
      </button>
    </template>
  </section>
</template>

<script setup lang="ts">
import CustomSelect from "../common/CustomSelect.vue";
import { onBeforeUnmount, onMounted, ref, computed } from "vue";
import { pickerScriptSource, sanitizeFeedbackText, type BrowserFeedbackSelection } from "./browser-feedback-picker.js";

interface WebviewElement extends HTMLElement {
  executeJavaScript(code: string, userGesture?: boolean): Promise<unknown>;
  capturePage(rect?: { x: number; y: number; width: number; height: number }): Promise<{ toDataURL(): string }>;
}
import type { BrowserFeedbackPayload, FeedbackTarget } from "./browser-feedback.js";
const props = defineProps<{ webview: WebviewElement; targets: FeedbackTarget[]; busy?: boolean }>();
const targetId = ref(props.targets.length === 1 ? props.targets[0].id : "");
const hasTarget = computed(() => props.targets.some((target) => target.id === targetId.value));
const emit = defineEmits<{ confirmed: [payload: BrowserFeedbackPayload]; cancelled: [] }>();
const selection = ref<BrowserFeedbackSelection | null>(null);
const screenshot = ref("");
const error = ref("");
const instruction = ref("");
let navListener: (() => void) | null = null;

async function pick() {
  try {
    const result = await props.webview.executeJavaScript(pickerScriptSource());
    if (!result || typeof result !== "object") {
      emit("cancelled");
      return;
    }
    const picked = result as BrowserFeedbackSelection;
    const { rect, selector, html } = picked;
    if (
      !rect ||
      ![rect.x, rect.y, rect.width, rect.height].every((v) => Number.isSafeInteger(v) && v >= 0 && v <= 16384) ||
      !rect.width ||
      !rect.height ||
      rect.width * rect.height > 16000000 ||
      typeof selector !== "string" ||
      typeof html !== "string"
    )
      throw new Error("Choose a smaller visible element.");
    selection.value = { selector: sanitizeFeedbackText(selector, 600), html: sanitizeFeedbackText(html, 1800), rect };
    const image = await props.webview.capturePage(picked.rect);
    const data = image.toDataURL();
    if (!data.startsWith("data:image/png;base64,")) throw new Error("The capture was empty. Choose a visible element.");
    screenshot.value = data;
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : "Could not capture this element.";
    window.strideterm?.logRenderer?.("error", "[browser-feedback] capture failed");
  }
}
function cancel() {
  emit("cancelled");
}
function confirm() {
  if (props.busy || !hasTarget.value || !selection.value || !screenshot.value || !instruction.value.trim()) return;
  emit("confirmed", {
    targetId: targetId.value,
    screenshot: screenshot.value,
    selector: selection.value.selector,
    html: selection.value.html,
    instruction: sanitizeFeedbackText(instruction.value),
  });
}
onMounted(() => {
  navListener = () => cancel();
  props.webview.addEventListener("did-start-navigation", navListener);
  props.webview.addEventListener("did-navigate", navListener);
  props.webview.addEventListener("did-navigate-in-page", navListener);
  void pick();
});
onBeforeUnmount(() => {
  if (navListener) {
    props.webview.removeEventListener("did-start-navigation", navListener);
    props.webview.removeEventListener("did-navigate", navListener);
    props.webview.removeEventListener("did-navigate-in-page", navListener);
  }
  void props.webview.executeJavaScript("window.__stridetermPickerCleanup?.()").catch((cause: unknown) => {
    window.strideterm?.logRenderer?.("warn", "[browser-feedback] picker cleanup failed", {
      message: cause instanceof Error ? cause.message : String(cause),
    });
  });
});
</script>

<style scoped>
.browser-feedback {
  position: absolute;
  z-index: 20;
  right: 12px;
  top: 12px;
  width: min(390px, calc(100% - 24px));
  max-height: calc(100% - 24px);
  overflow: auto;
  padding: 12px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--surface-dialog);
  box-shadow: 0 8px 32px #0005;
  display: grid;
  gap: 8px;
}
.browser-feedback__heading {
  display: flex;
  justify-content: space-between;
  align-items: center;
}
.browser-feedback__hint,
.browser-feedback__error {
  margin: 0;
  font-size: 13px;
}
.browser-feedback__error {
  color: var(--danger, #e66);
}
.browser-feedback__preview {
  width: 100%;
  max-height: 180px;
  object-fit: contain;
  background: #fff;
}
.browser-feedback__field {
  display: grid;
  gap: 4px;
  font-size: 12px;
}
.browser-feedback input,
.browser-feedback textarea {
  width: 100%;
  box-sizing: border-box;
}
.browser-feedback textarea {
  resize: vertical;
}
</style>
