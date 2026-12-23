<template>
  <div class="workspace-pane__body workspace-pane__body--browser">
    <form class="browser-url-bar" @submit.prevent="navigateTo(urlValue.trim())">
      <button
        v-if="isElectron"
        type="button"
        data-browser-action="back"
        class="button button--ghost browser-url-bar__btn"
        title="Go back to the previous page in this embedded browser tab's history."
        @click="goBack"
      >
        &#8592;
      </button>
      <button
        v-if="isElectron"
        type="button"
        data-browser-action="forward"
        class="button button--ghost browser-url-bar__btn"
        title="Go forward to the next page in this embedded browser tab's history."
        @click="goForward"
      >
        &#8594;
      </button>
      <button
        type="button"
        data-browser-action="reload"
        class="button button--ghost browser-url-bar__btn"
        title="Reload the current page in this embedded browser tab — re-fetches the document and runs all its scripts again."
        @click="reload"
      >
        &#x21BB;
      </button>
      <input
        v-model="urlValue"
        type="text"
        class="browser-url-bar__input"
        :placeholder="homeUrl"
        title="Navigate the embedded browser to this URL. Press Enter to load it; the http:// scheme is added automatically when missing."
        @focus="(e) => (e.target as HTMLInputElement)?.select()"
      />
      <button
        type="button"
        data-browser-action="home"
        class="button button--ghost browser-url-bar__btn"
        title="Reset the embedded browser to this tab's saved home URL — same as opening a fresh browser tab from this template."
        @click="goHome"
      >
        &#x2302;
      </button>
      <button
        type="button"
        data-browser-action="external"
        class="button button--ghost browser-url-bar__btn"
        title="Open the current page in your operating system's default web browser instead of the embedded view — handy when you need extensions, autofill, or saved logins."
        @click="openExternal"
      >
        &#x2197;
      </button>
    </form>
    <div
      ref="embedContainerRef"
      class="browser-embed-container"
      style="flex: 1; min-height: 0; display: flex; flex-direction: column"
    >
      <button v-if="isElectron && !feedbackOpen" type="button" class="browser-feedback-launch button button--sm" @click="feedbackOpen = true">Give feedback</button>
      <BrowserFeedbackPicker
        v-if="feedbackOpen && embedElement"
        :webview="embedElement"
        @cancelled="feedbackOpen = false"
        @confirmed="onFeedbackConfirmed"
      />
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, onMounted, computed } from "vue";
import BrowserFeedbackPicker, { type BrowserFeedbackPayload } from "./BrowserFeedbackPicker.vue";
const props = withDefaults(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  defineProps<{ tab: Record<string, any>; showHeader?: boolean }>(),
  { showHeader: false },
);

const embedContainerRef = ref<HTMLDivElement | null>(null);
const embedElement = ref<any>(null);
const feedbackOpen = ref(false);
const emit = defineEmits<{ feedbackConfirmed: [payload: BrowserFeedbackPayload] }>();

const homeUrl = computed(() => props.tab.url || "about:blank");
const isElectron = !!window.strideterm;
const isDark = document.documentElement.dataset.theme !== "light";
const embedBg = isDark ? "#1c1c20" : "#fff";
const isValidUrl = computed(() => homeUrl.value.length > 10);

const urlValue = ref(isValidUrl.value ? homeUrl.value : "");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let embed: any = null;

function onFeedbackConfirmed(payload: BrowserFeedbackPayload) {
  feedbackOpen.value = false;
  emit("feedbackConfirmed", payload);
}

function navigateTo(target: string) {
  if (!target) return;
  if (!/^https?:\/\//i.test(target)) target = "https://" + target;
  urlValue.value = target;
  if (isElectron && embed) {
    try {
      embed.loadURL(target);
    } catch {
      embed.setAttribute("src", target);
    }
  } else if (embed) {
    embed.src = target;
  }
}

function goBack() {
  if (isElectron && embed?.goBack) embed.goBack();
}

function goForward() {
  if (isElectron && embed?.goForward) embed.goForward();
}

function reload() {
  if (isElectron && embed?.reload) embed.reload();
  else if (embed) embed.src = embed.src; // eslint-disable-line no-self-assign -- iframe reload trick
}

function goHome() {
  navigateTo(homeUrl.value);
}

function openExternal() {
  const url = isElectron && embed?.getURL ? embed.getURL() : embed?.src;
  if (url && url !== "about:blank") {
    if (window.strideterm?.openExternal) window.strideterm.openExternal(url);
    else window.open(url, "_blank");
  }
}

onMounted(() => {
  if (!embedContainerRef.value) return;

  if (isElectron) {
    embed = document.createElement("webview");
    if (props.tab.isolatedBrowserSession === true) {
      embed.setAttribute("partition", `browser-tab-${props.tab.id}`);
    }
    embed.setAttribute("src", isValidUrl.value ? homeUrl.value : "about:blank");
    embed.setAttribute("allowpopups", "");
    if (isDark) embed.setAttribute("webpreferences", "darkTheme=yes");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    embed.addEventListener("did-navigate", (e: any) => {
      urlValue.value = e.url;
      // Sync tab title in store's tab strip (best-effort)
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    embed.addEventListener("did-navigate-in-page", (e: any) => {
      if (e.isMainFrame) urlValue.value = e.url;
    });
  } else {
    embed = document.createElement("iframe");
    embed.src = isValidUrl.value ? homeUrl.value : "about:blank";
    embed.setAttribute(
      "sandbox",
      "allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox",
    );
  }

  embed.style.cssText = `flex:1;min-height:0;border:none;background:${embedBg};border-radius:0 0 3px 3px;width:100%;`;
  embedElement.value = embed;
  embedContainerRef.value.appendChild(embed);
});
</script>

<style scoped>
.browser-embed-container { position: relative; }
.browser-feedback-launch { position: absolute; z-index: 3; right: 10px; top: 10px; }
</style>
