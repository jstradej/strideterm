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
      <button
        v-if="canPick"
        type="button"
        class="button button--ghost button--sm"
        data-browser-action="feedback"
        :disabled="feedbackOpen"
        title="Select a page element and send feedback to a local agent tab"
        @click="feedbackOpen = true"
      >
        Give feedback
      </button>
    </form>
    <div
      ref="embedContainerRef"
      class="browser-embed-container"
      style="flex: 1; min-height: 0; display: flex; flex-direction: column"
    >
      <BrowserFeedbackPicker
        v-if="feedbackOpen && embedElement"
        :webview="embedElement"
        :targets="targets"
        :busy="sending"
        @cancelled="closeFeedback"
        @confirmed="onFeedbackConfirmed"
      />
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, onMounted, computed, onBeforeUnmount, shallowRef } from "vue";
import BrowserFeedbackPicker from "./BrowserFeedbackPicker.vue";
import { feedbackTargets, insertBrowserFeedback, type BrowserFeedbackPayload } from "./browser-feedback.js";
import { useAppStore } from "../../stores/app.js";
import { useNotificationStore } from "../../stores/notifications.js";
import { hasAttachmentUpload } from "../../composables/useAttachmentUpload.js";
import { isPeerWindow } from "../../window-backend.js";

const props = defineProps<{ workspaceId: string; panelId: string; showHeader?: boolean }>();
const store = useAppStore();
const notifications = useNotificationStore();
const panel = computed(() =>
  store.payload?.appState?.workspaces
    .find((ws) => ws.id === props.workspaceId)
    ?.panels.find((p) => p.id === props.panelId),
);
const homeUrl = computed(() => panel.value?.command || "about:blank");
const embedContainerRef = ref<HTMLDivElement | null>(null);
const embedElement = shallowRef<InstanceType<typeof BrowserFeedbackPicker>["$props"]["webview"] | null>(null);
const feedbackOpen = ref(false);
const sending = ref(false);
let generation = 0;
function closeFeedback() {
  generation++;
  feedbackOpen.value = false;
}
onBeforeUnmount(closeFeedback);
const canPick = computed(
  () =>
    isElectron &&
    !isPeerWindow() &&
    !store.getApi()?.isRemote &&
    hasAttachmentUpload(store.getApi()) &&
    store.myActiveWorkspaceId === props.workspaceId &&
    !!panel.value,
);
const targets = computed(() =>
  canPick.value && store.activeWorkspace?.id === props.workspaceId
    ? feedbackTargets(
        store.activeWorkspace,
        store.myActiveProfileId || "default",
        store.workspaceTabs,
        store.payload?.attention?.isolation,
      )
    : [],
);
const isElectron = !!window.strideterm;
const isDark = document.documentElement.dataset.theme !== "light";
const embedBg = isDark ? "#1c1c20" : "#fff";
const isValidUrl = computed(() => /^https?:\/\//i.test(homeUrl.value));

const urlValue = ref(isValidUrl.value ? homeUrl.value : "");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let embed: any = null;

async function onFeedbackConfirmed(payload: BrowserFeedbackPayload) {
  if (sending.value) return;
  const token = generation;
  const target = targets.value.find((t) => t.id === payload.targetId);
  const workspaceId = props.workspaceId;
  const valid = () =>
    token === generation &&
    feedbackOpen.value &&
    !!target &&
    workspaceId === props.workspaceId &&
    targets.value.some((t) => t.id === target.id && t.provider === target.provider);
  sending.value = true;
  try {
    await insertBrowserFeedback(store.getApi(), workspaceId, payload, valid);
    closeFeedback();
    await store.activateView(payload.targetId);
  } catch (error) {
    notifications.showError("Could not insert page feedback", error, { workspaceId });
  } finally {
    sending.value = false;
  }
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
    if (panel.value?.isolatedBrowserSession === true) {
      embed.setAttribute("partition", `browser-tab-browser:${props.panelId}`);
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
.browser-embed-container {
  position: relative;
}
</style>
