<template>
  <section class="browser-feedback" data-testid="browser-feedback">
    <header class="browser-feedback__heading">
      <strong>Page feedback</strong>
      <button type="button" class="button button--ghost" aria-label="Cancel page feedback" @click="cancel">Cancel</button>
    </header>
    <p v-if="!selection" class="browser-feedback__hint">Click one page element to capture it. Escape cancels. Page actions are disabled while picking.</p>
    <template v-else>
      <img v-if="screenshot" class="browser-feedback__preview" :src="screenshot" alt="Cropped preview of the selected page element" />
      <p v-else-if="error" class="browser-feedback__error" role="alert">{{ error }}</p>
      <label class="browser-feedback__field">CSS selector <input :value="selection.selector" readonly /></label>
      <label class="browser-feedback__field">Element HTML <textarea :value="selection.html" readonly rows="4" /></label>
      <label class="browser-feedback__field">Instruction <textarea v-model="instruction" rows="3" maxlength="500" autofocus /></label>
      <button type="button" class="button" :disabled="!screenshot || !instruction.trim()" @click="confirm">Confirm feedback</button>
    </template>
  </section>
</template>

<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from "vue";
import { pickerScriptSource, sanitizeFeedbackText, type BrowserFeedbackSelection } from "./browser-feedback-picker.js";

interface WebviewElement extends HTMLElement {
  executeJavaScript(code: string, userGesture?: boolean): Promise<unknown>;
  capturePage(rect?: { x: number; y: number; width: number; height: number }): Promise<{ toDataURL(): string }>;
}
export interface BrowserFeedbackPayload { screenshot: string; selector: string; html: string; instruction: string }
const props = defineProps<{ webview: WebviewElement }>();
const emit = defineEmits<{ confirmed: [payload: BrowserFeedbackPayload]; cancelled: [] }>();
const selection = ref<BrowserFeedbackSelection | null>(null);
const screenshot = ref("");
const error = ref("");
const instruction = ref("Please review this element and suggest a change:");
let navListener: (() => void) | null = null;

async function pick() {
  try {
    const result = await props.webview.executeJavaScript(pickerScriptSource());
    if (!result || typeof result !== "object") { emit("cancelled"); return; }
    const picked = result as BrowserFeedbackSelection;
    selection.value = picked;
    const image = await props.webview.capturePage(picked.rect);
    screenshot.value = image.toDataURL();
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : "Could not capture this element.";
  }
}
async function cancel() {
  try {
    await props.webview.executeJavaScript("window.__stridetermPickerCleanup?.()");
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : "Could not stop the page picker.";
    window.strideterm?.logRenderer?.("warn", "[browser-feedback] picker cleanup failed", { message: error.value });
  }
  emit("cancelled");
}
function confirm() {
  if (!selection.value || !screenshot.value) return;
  emit("confirmed", { screenshot: screenshot.value, selector: selection.value.selector, html: selection.value.html, instruction: sanitizeFeedbackText(instruction.value) });
}
onMounted(() => {
  navListener = () => cancel();
  props.webview.addEventListener("did-navigate", navListener);
  props.webview.addEventListener("did-navigate-in-page", navListener);
  void pick();
});
onBeforeUnmount(() => {
  if (navListener) {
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
.browser-feedback { position: absolute; z-index: 20; right: 12px; top: 12px; width: min(390px, calc(100% - 24px)); max-height: calc(100% - 24px); overflow: auto; padding: 12px; border: 1px solid var(--border-color); border-radius: 8px; background: var(--surface-color, #202126); box-shadow: 0 8px 32px #0005; display: grid; gap: 8px; }
.browser-feedback__heading { display: flex; justify-content: space-between; align-items: center; }
.browser-feedback__hint,.browser-feedback__error { margin: 0; font-size: 13px; }
.browser-feedback__error { color: var(--danger-color, #e66); }
.browser-feedback__preview { width: 100%; max-height: 180px; object-fit: contain; background: #fff; }
.browser-feedback__field { display: grid; gap: 4px; font-size: 12px; }
.browser-feedback input,.browser-feedback textarea { width: 100%; box-sizing: border-box; }
.browser-feedback textarea { resize: vertical; }
</style>
