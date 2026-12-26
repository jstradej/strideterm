<template>
  <!-- Mobile composer input bar. xterm.js on Android/iOS suffers from a
       long-standing upstream bug (xtermjs/xterm.js#3600): predictive
       keyboards (GBoard, Samsung) drive input through IME composition
       events that xterm's hidden textarea mishandles, producing duplicated
       and corrupted characters. Instead of fighting the IME, this bar
       side-steps it: the user types into a plain <input> where predictive
       text behaves correctly, and the finished line is pushed to the PTY
       over the same channel xterm's onData uses. The accessory key row
       covers the control keys mobile keyboards lack (Esc, Tab, arrows,
       Ctrl+C) so TUI apps stay drivable without the hardware keyboard.
       Rendered only for remote (web/mobile) transports; desktop viewports
       hide it via the mobile.css media query. Direct typing into the
       terminal still works — the bar is additive, not a replacement. -->
  <div
    v-if="isWebClient(api) && targetSessionId"
    ref="barRef"
    class="mobile-input-bar"
    :class="{
      'mobile-input-bar--collapsed': panelCollapsed,
      'mobile-input-bar--editor-expanded': editorExpanded,
      'mobile-input-bar--landscape': landscape,
      'mobile-input-bar--system': landscape && systemKeyboard && !panelCollapsed,
      'mobile-input-bar--rail': sideRailActive && !panelCollapsed,
    }"
    :style="sideRailActive ? railStyle : undefined"
    data-role="mobile-input-bar"
  >
    <button
      v-if="panelCollapsed"
      type="button"
      class="mobile-input-bar__expand"
      title="Expand the terminal input bar — a plain text field where mobile autocorrect works correctly, plus Esc / Tab / arrow / Ctrl+C keys. Lines you type are sent to the active terminal on ⏎ or the send button."
      @click="expand"
    >
      {{ landscape ? "⌨" : "⌨ Input bar" }}
      <span
        v-if="!landscape"
        class="disclosure-chevron disclosure-chevron--down disclosure-chevron--open"
        aria-hidden="true"
      />
    </button>
    <template v-else>
      <CompactTerminalKeyboard v-if="compactKeyboard" @insert="insertCompact" @backspace="insertCompact('', true)" />
      <div class="mobile-input-bar__keys">
        <button
          v-for="key in landscape ? landscapeVisibleKeys : accessoryKeys"
          :key="key.label"
          type="button"
          class="mobile-input-bar__key"
          :title="key.title"
          :aria-label="key.label"
          :aria-describedby="helpKey?.label === key.label ? 'mobile-input-bar-key-help' : undefined"
          @mousedown.prevent
          @pointerdown="startKeyHelp(key, $event)"
          @pointermove="moveKeyHelp($event)"
          @pointerup="endKeyHelp"
          @pointercancel="cancelKeyHelp"
          @contextmenu.prevent
          @click="onKeyClick(key)"
        >
          {{ landscape && key.label === "⇧Tab" ? "⇤" : key.label }}
        </button>
        <button
          v-if="!landscape"
          type="button"
          class="mobile-input-bar__key mobile-input-bar__key--slash"
          title="Insert / into the field to start an agent slash command, then finish typing and send with ⏎ or the send button."
          @mousedown.prevent
          @click="insertSlash"
        >
          /
        </button>
        <button
          v-if="!landscape"
          type="button"
          class="mobile-input-bar__key mobile-input-bar__key--paste"
          title="Paste the clipboard into the field — review or edit the text, then send it with ⏎ or the send button. If the browser blocks clipboard access, long-press the field and paste from its menu instead."
          @mousedown.prevent
          @click="pasteFromClipboard"
        >
          📋
        </button>
        <button
          v-if="!landscape && hostAvailable"
          type="button"
          class="mobile-input-bar__key mobile-input-bar__key--attachment"
          title="Attach a file and insert its path into this draft"
          aria-label="Attach a file"
          :disabled="composing || !!attachmentPending"
          @mousedown.prevent
          @click="requestAttachmentCompose"
        >
          📎
        </button>
        <div class="mobile-input-bar__more">
          <button
            type="button"
            class="mobile-input-bar__key mobile-input-bar__key--more"
            :class="{ 'mobile-input-bar__key--active': menuOpen }"
            title="More keys and actions — arrows, Home/End, Ctrl+Home/Ctrl+End, Ctrl+C, Ctrl+R, Ctrl+L, slash commands, copy the visible screen, and select text by hand."
            aria-haspopup="true"
            :aria-expanded="menuOpen"
            @mousedown.prevent
            @click="toggleMenu"
          >
            ⋯
          </button>
        </div>
        <button
          v-if="!landscape"
          type="button"
          class="mobile-input-bar__key mobile-input-bar__key--collapse"
          title="Collapse the input bar to a slim handle so the terminal gets the vertical space back. Tap the handle to bring it back."
          @mousedown.prevent
          @click="collapse"
        >
          <span class="disclosure-chevron disclosure-chevron--down" aria-hidden="true" />
        </button>
      </div>
      <template v-if="menuOpen">
        <div class="mobile-input-bar__menu-backdrop" @mousedown.prevent @click="menuOpen = false"></div>
        <div class="mobile-input-bar__menu" @mousedown.prevent>
          <button
            v-if="landscape"
            type="button"
            class="mobile-input-bar__menu-item"
            data-role="mobile-input-bar-keyboard-mode"
            @click="toggleKeyboardMode"
          >
            {{ systemKeyboard ? "Use compact keyboard" : "Use system keyboard" }}
          </button>
          <button v-if="landscape" type="button" class="mobile-input-bar__menu-item" @click="collapse">
            {{ nativeSessionRail ? "Hide keyboard" : "Hide input bar" }}
          </button>
          <button
            type="button"
            class="mobile-input-bar__menu-item"
            role="menuitemcheckbox"
            :aria-checked="hideAfterSend"
            @click="toggleHideAfterSend"
          >
            {{ hideAfterSend ? "✓ " : "" }}Hide keyboard after sending
          </button>
          <button
            type="button"
            class="mobile-input-bar__menu-item"
            role="menuitemcheckbox"
            :aria-checked="editorExpanded"
            data-role="mobile-input-bar-multiline-mode"
            title="Multi-line mode — ⏎ adds a new line and the send button sends. Turn it off to send with ⏎ again."
            @click="toggleMultilineMode"
          >
            {{ editorExpanded ? "✓ " : "" }}Multi-line mode
          </button>
          <button
            v-if="landscape"
            type="button"
            class="mobile-input-bar__menu-item"
            title="Paste the clipboard into the field — review or edit the text, then send it with ⏎ or the send button. If the browser blocks clipboard access, long-press the field and paste from its menu instead."
            @click="pasteFromClipboard"
          >
            📋&nbsp;&nbsp;Paste
          </button>
          <button
            v-if="landscape && hostAvailable"
            type="button"
            class="mobile-input-bar__menu-item"
            data-role="mobile-input-bar-attach-menu"
            title="Attach a file and insert its path into this draft"
            aria-label="Attach a file"
            :disabled="composing || !!attachmentPending"
            @click="requestAttachmentCompose"
          >
            📎&nbsp;&nbsp;Attach file
          </button>
          <button
            type="button"
            class="mobile-input-bar__menu-item"
            title="Insert / into the field to start an agent slash command, then finish typing and send with ⏎ or the send button."
            @click="insertSlash"
          >
            /&nbsp;&nbsp;Slash command
          </button>
          <button
            v-for="cmd in slashCommands"
            :key="cmd"
            type="button"
            class="mobile-input-bar__menu-item mobile-input-bar__menu-item--cmd"
            :title="`Put ${cmd} in the field, ready to send with ⏎ or the send button (or add arguments first).`"
            @click="setSlashCommand(cmd)"
          >
            {{ cmd }}
          </button>
          <div class="mobile-input-bar__menu-sep" role="separator"></div>
          <button
            type="button"
            class="mobile-input-bar__menu-item"
            title="Copy the text currently visible in the terminal to the clipboard — usually the agent's latest answer."
            @click="copyScreen"
          >
            📄&nbsp;&nbsp;Copy screen
          </button>
          <button
            type="button"
            class="mobile-input-bar__menu-item"
            data-role="mobile-input-bar-select-text"
            title="Open a snapshot of the visible screen you can select by hand — long-press a word, drag the handles, then copy just that part. The terminal keeps running behind it."
            @click="selectText"
          >
            ✂️&nbsp;&nbsp;Select text
          </button>
          <button
            v-for="key in landscape ? landscapeOverflowKeys : menuKeys"
            :key="key.label"
            type="button"
            class="mobile-input-bar__menu-item mobile-input-bar__menu-item--key"
            :title="key.title"
            :aria-label="key.label"
            :aria-describedby="helpKey?.label === key.label ? 'mobile-input-bar-key-help' : undefined"
            @pointerdown="startKeyHelp(key, $event)"
            @pointermove="moveKeyHelp($event)"
            @pointerup="endKeyHelp"
            @pointercancel="cancelKeyHelp"
            @contextmenu.prevent
            @click="onMenuKeyClick(key)"
          >
            {{ key.menuLabel || key.label }}
          </button>
        </div>
      </template>
      <Teleport to="body">
        <div
          v-if="helpKey"
          id="mobile-input-bar-key-help"
          class="mobile-input-bar__key-help"
          :class="{ 'mobile-input-bar__key-help--landscape': landscape }"
          role="tooltip"
        >
          <span
            ><strong>{{ helpKey.menuLabel || helpKey.label }}</strong> — {{ helpKey.title }}</span
          >
          <button type="button" aria-label="Dismiss key help" @click="dismissKeyHelp">×</button>
        </div>
      </Teleport>
      <!-- Chromium maps autocomplete="off" on the input to Android NO_SUGGESTIONS.
           Keep prediction enabled, with form/vendor password-manager opt-outs and
           dropAutofilledValue() guarding unsolicited values. -->
      <form class="mobile-input-bar__row" autocomplete="off" @submit.prevent="sendComposed">
        <textarea
          ref="inputRef"
          v-model="draft"
          rows="1"
          :inputmode="compactKeyboard ? 'none' : 'text'"
          class="mobile-input-bar__input"
          :placeholder="
            editorExpanded
              ? 'Compose a multi-line prompt — ⏎ adds a line, send with the button'
              : 'Type a command — ⏎ sends it'
          "
          name="strideterm-terminal-line"
          autocomplete="on"
          autocorrect="on"
          spellcheck="true"
          data-1p-ignore
          data-lpignore="true"
          data-bwignore="true"
          data-form-type="other"
          autocapitalize="none"
          :enterkeyhint="editorExpanded ? 'enter' : 'send'"
          title="Compose text for the active terminal. Mobile predictive text and autocorrect work normally here — what you see is exactly what gets sent."
          data-role="mobile-input-bar-input"
          @focus="touched = true"
          @input="resizeInput"
          @keydown="onInputKeydown"
          @compositionstart="handleCompositionStart"
          @compositionend="handleCompositionEnd"
        />
        <button
          v-if="voiceAvailable"
          type="button"
          class="mobile-input-bar__voice"
          :class="{ 'mobile-input-bar__voice--listening': !!voicePending }"
          data-role="mobile-input-bar-voice"
          aria-label="Dictate a prompt"
          title="Dictate with the phone's speech recognition — the text lands in this field for you to review and edit; nothing is sent until you press send."
          :disabled="!!voicePending"
          @mousedown.prevent
          @click="requestVoiceDictation"
        >
          <svg
            viewBox="0 0 20 20"
            width="20"
            height="20"
            fill="none"
            stroke="currentColor"
            stroke-width="1.5"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
            focusable="false"
          >
            <path d="M10 2.5a2.5 2.5 0 0 0-2.5 2.5v4a2.5 2.5 0 0 0 5 0V5A2.5 2.5 0 0 0 10 2.5Z" />
            <path d="M16 9v1a6 6 0 0 1-12 0V9m6 7v2m-3.5 0h7" />
          </svg>
        </button>
        <button
          type="submit"
          class="mobile-input-bar__send"
          title="Send the composed line (plus Enter) to the active terminal. With an empty field this sends a bare Enter — handy for confirming prompts."
          @mousedown.prevent
        >
          ⏎
        </button>
      </form>
      <p
        v-if="multilineNotice"
        class="mobile-input-bar__notice"
        role="status"
        data-role="mobile-input-bar-multiline-notice"
      >
        This program hasn't enabled bracketed paste, so each line would be sent as its own Enter. Send again to confirm.
      </p>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, inject, nextTick, onMounted, onUnmounted, ref, watch } from "vue";
import CompactTerminalKeyboard from "./CompactTerminalKeyboard.vue";
import { useIsNarrow } from "../../composables/useIsNarrow.js";
import { apiKey } from "../../types/keys.js";
import type { Transport } from "../../transport.js";
import { useAppStore } from "../../stores/app.js";
import { resolveInputOriginWorkspaceId } from "../../app/selectors.js";
import type { CompanionPrimaryTaskRunner } from "../../../electron/shared/companion-primary.js";
import { useTerminalStore } from "../../stores/terminal.js";
import { useNotificationStore } from "../../stores/notifications.js";
import { isWebClient } from "../../lib/client-kind.js";
import {
  readMobileInputBarCollapsed,
  readMobileInputDraft,
  writeMobileInputBarCollapsed,
  writeMobileInputDraft,
} from "../../app/helpers.js";

const api = inject<Transport>(apiKey);
const store = useAppStore();
const termStore = useTerminalStore();
const notifications = useNotificationStore();

function toast(title: string, body: string, kind: "info" | "error" = "info"): void {
  notifications.pushEphemeralToast({ title, body, kind, durationMs: 3000 });
}

// The session list is authoritative: virtual panes can use arbitrary view ID
// formats, while every writable terminal has a matching runtime session.
const targetSessionId = computed<string | null>(() => {
  if (store.isGridVisible) return null;
  const hosted = store.hostedTerminal;
  const candidate =
    hosted && hosted.hostViewId === store.activeViewId ? hosted.sessionId : store.activeViewId || store.activeSessionId;
  if (!candidate) return null;
  // A borrowed Companion Primary writes to the SOURCE session, which is not in
  // this workspace's session list. The projected tab is the validation: it
  // only exists while the relocation is live, and it disappears atomically
  // with it — so a completed loop can never leave a stale write target here.
  const projected = (
    store.workspaceTabs as Array<{ id: string; type: string; sessionId?: string; borrowed?: boolean }>
  ).find((tab) => tab.id === candidate);
  if (projected?.borrowed) return projected.type === "terminal" ? projected.sessionId || null : null;
  const workspacePayload = store.payload?.workspace as unknown as {
    sessions?: Array<{ sessionId: string }>;
  } | null;
  const sessions = workspacePayload?.sessions || [];
  return sessions.some((session) => session.sessionId === candidate) ? candidate : null;
});

const draft = ref("");
const multilineNotice = ref(false);
const editorExpanded = ref(false);
function toggleMultilineMode(): void {
  menuOpen.value = false;
  editorExpanded.value = !editorExpanded.value;
  void nextTick(resizeInput);
}
const collapsed = ref(readMobileInputBarCollapsed());
const inputRef = ref<HTMLTextAreaElement | null>(null);
const { isMobile, isPortrait, hasCoarsePointer } = useIsNarrow();
const nativeSessionRail = ref(document.documentElement.classList.contains("native-session-rail"));
const devicePortrait = ref(readDevicePortrait());
const orientationPortrait = computed(() =>
  hasCoarsePointer.value && devicePortrait.value !== null ? devicePortrait.value : isPortrait.value,
);
const landscape = computed(() => (isMobile.value || nativeSessionRail.value) && !orientationPortrait.value);
let keyboardFocusGeneration = 0;
watch(
  [landscape, nativeSessionRail, targetSessionId],
  () => {
    keyboardFocusGeneration++;
    cancelKeyHelp();
    dismissKeyHelp();
  },
  { flush: "sync" },
);

function readDevicePortrait(): boolean | null {
  const orientationType = window.screen.orientation?.type;
  if (orientationType?.startsWith("portrait")) return true;
  if (orientationType?.startsWith("landscape")) return false;

  const { width, height } = window.screen;
  if (width > 0 && height > 0 && width !== height) return height > width;
  return null;
}

function updateDeviceOrientation(): void {
  devicePortrait.value = readDevicePortrait();
}
const landscapeExpanded = ref(false);
const panelCollapsed = computed(() =>
  landscape.value ? !nativeSessionRail.value && !landscapeExpanded.value : collapsed.value,
);
const systemKeyboard = ref(true);
const hideAfterSend = ref(readHideAfterSend());
function readHideAfterSend(): boolean {
  try {
    return localStorage.getItem("strideterm.mobile.hideKeyboardAfterSend") === "true";
  } catch {
    return false;
  }
}
function toggleHideAfterSend() {
  menuOpen.value = false;
  hideAfterSend.value = !hideAfterSend.value;
  try {
    localStorage.setItem("strideterm.mobile.hideKeyboardAfterSend", String(hideAfterSend.value));
  } catch {
    /* Storage can be unavailable in private browsing. */
  }
}
function finishSending() {
  if (hideAfterSend.value) collapse();
}
const compactKeyboard = computed(() => landscape.value && !systemKeyboard.value);

watch(landscape, async () => {
  const wasFocused = inputRef.value === document.activeElement;
  landscapeExpanded.value = false;
  systemKeyboard.value = true;
  if (wasFocused) {
    collapsed.value = false;
    landscapeExpanded.value = true;
    await nextTick();
    inputRef.value?.focus({ preventScroll: true });
  }
});
async function toggleKeyboardMode() {
  keyboardFocusGeneration++;
  menuOpen.value = false;
  inputRef.value?.blur();
  systemKeyboard.value = !systemKeyboard.value;
  await nextTick();
  inputRef.value?.focus({ preventScroll: true });
}
function insertCompact(text: string, backspace = false) {
  const input = inputRef.value;
  const value = composing.value ? (input?.value ?? draft.value) : draft.value;
  ignoreCompositionEnd.value = composing.value;
  composing.value = false;
  submitAfterComposition.value = false;
  let start = input?.selectionStart ?? value.length;
  const end = input?.selectionEnd ?? start;
  if (backspace && start === end) {
    const previous = Array.from(value.slice(0, start)).at(-1);
    start -= previous?.length ?? 0;
  }
  draft.value = value.slice(0, start) + text + value.slice(end);
  valueAfterIgnoredComposition = draft.value;
  if (input) input.value = draft.value;
  touched.value = true;
  const caret = start + text.length;
  void nextTick(() => {
    input?.focus({ preventScroll: true });
    input?.setSelectionRange(caret, caret);
  });
}

const composing = ref(false);
const submitAfterComposition = ref(false);
const ignoreCompositionEnd = ref(false);
// What the field must contain after an ignored compositionend: "" for cancel/
// flush keys and session switches, the merged draft after paste. Vue's v-model
// commits the IME echo into `draft` on the same compositionend event (in
// listener order we don't control), so the ignore branch can't trust `draft` —
// it restores from this instead.
let valueAfterIgnoredComposition = "";

// Whether the field's content is explained: the user focused it (typing needs
// focus on both touch and desktop) or the bar itself wrote the draft. A
// password manager autofills without either, so this separates "we know where
// this text came from" from "something else put it here". The write paths set
// it directly rather than relying on their inputRef.focus() to emit a focus
// event — focus() is a no-op on an already-focused element, and iOS Safari can
// refuse programmatic focus outright.
const touched = ref(false);

// How long after mount an unexplained value still counts as autofill. Managers
// fill during or right after page load; 600ms covers the slow ones without
// leaving a window where a real draft could be dropped.
const AUTOFILL_SETTLE_MS = 600;

// The composer always starts empty, so any content in an untouched field came
// from a password manager that ignored the opt-out attributes on the input.
// Drop it: an autofilled value sitting in the bar is one ⏎ away from being
// written to the PTY.
function dropAutofilledValue(): void {
  if (touched.value) return;
  if (!draft.value && !inputRef.value?.value) return;
  draft.value = "";
  if (inputRef.value) inputRef.value.value = "";
}

/**
 * Puts back what this client was typing at [sessionId], if anything.
 *
 * `touched` is set with it, and that is deliberate rather than incidental: the autofill guard drops
 * unexplained text because an autofilled value is one ⏎ away from the PTY, and this text IS
 * explained — it is the draft this same browsing context wrote and stored. Nothing here sends
 * anything; the user still has to press enter (production hardening §5 "Session" 6).
 */
function restoreDraft(sessionId: string | null): void {
  const stored = sessionId ? readMobileInputDraft(sessionId) : "";
  if (!stored) return;
  rewritingDraft = true;
  draft.value = stored;
  if (inputRef.value) inputRef.value.value = stored;
  touched.value = true;
  rewritingDraft = false;
}

// The input is created by Vue, so a manager can only reach it after mount —
// one check once the fill window has passed is enough.
async function focusComposer() {
  if (!targetSessionId.value) return;
  nativeSessionRail.value = document.documentElement.classList.contains("native-session-rail");
  await nextTick();
  await expand();
  await nextTick();
  inputRef.value?.focus({ preventScroll: true });
}
async function toggleSystemKeyboard(event: Event) {
  const sessionId = targetSessionId.value;
  if (!sessionId) return;
  const show = (event as CustomEvent<{ show?: boolean }>).detail?.show === true;
  const generation = ++keyboardFocusGeneration;
  const requestIsCurrent = () => generation === keyboardFocusGeneration && sessionId === targetSessionId.value;
  if (!show) {
    inputRef.value?.blur();
    return;
  }
  systemKeyboard.value = true;
  if (landscape.value) landscapeExpanded.value = true;
  else if (panelCollapsed.value) await expand();
  await nextTick();
  if (!requestIsCurrent()) return;
  inputRef.value?.blur();
  await nextTick();
  if (!requestIsCurrent()) return;
  inputRef.value?.focus({ preventScroll: true });
}
function updateNativeSessionRail() {
  nativeSessionRail.value = document.documentElement.classList.contains("native-session-rail");
  updateRailMetrics();
}
let nativeSessionRailObserver: MutationObserver | undefined;
onUnmounted(() => {
  cancelKeyHelp();
  keyboardFocusGeneration++;
  window.screen.orientation?.removeEventListener("change", updateDeviceOrientation);
  window.removeEventListener("orientationchange", updateDeviceOrientation);
  postKeyboardAvailability(false);
  window.removeEventListener("strideterm:focus-composer", focusComposer);
  window.removeEventListener("strideterm:toggle-system-keyboard", toggleSystemKeyboard);
  window.removeEventListener("strideterm:native-session-rail-change", updateNativeSessionRail);
  nativeSessionRailObserver?.disconnect();
  railResizeObserver?.disconnect();
  window.removeEventListener("resize", updateRailMetrics);
  window.removeEventListener("resize", resizeInput);
  window.visualViewport?.removeEventListener("resize", updateRailMetrics);
  window.visualViewport?.removeEventListener("resize", resizeInput);
  window.visualViewport?.removeEventListener("scroll", updateRailMetrics);
  window.removeEventListener("strideterm:attachment-compose-open", requestAttachmentCompose);
  window.removeEventListener("strideterm:attachment-targets", reportAttachmentTargets);
  window.removeEventListener("strideterm:attachment-compose-result", handleAttachmentCompose);
  window.removeEventListener("strideterm:attachment-compose-cancel", handleAttachmentComposeCancel);
  window.removeEventListener("strideterm:voice-dictation-result", handleVoiceDictationResult);
  window.removeEventListener("strideterm:voice-dictation-cancel", handleVoiceDictationCancel);
  clearTimeout(voiceTimer);
});
onMounted(() => {
  observeRailGeometry();
  window.addEventListener("resize", updateRailMetrics);
  window.addEventListener("resize", resizeInput);
  window.visualViewport?.addEventListener("resize", updateRailMetrics);
  window.visualViewport?.addEventListener("resize", resizeInput);
  window.visualViewport?.addEventListener("scroll", updateRailMetrics);
  window.screen.orientation?.addEventListener("change", updateDeviceOrientation);
  window.addEventListener("orientationchange", updateDeviceOrientation);
  updateNativeSessionRail();
  postKeyboardAvailability(isWebClient(api) && !!targetSessionId.value);
  window.addEventListener("strideterm:focus-composer", focusComposer);
  window.addEventListener("strideterm:toggle-system-keyboard", toggleSystemKeyboard);
  window.addEventListener("strideterm:native-session-rail-change", updateNativeSessionRail);
  voiceCapable.value = readVoiceCapability();
  nativeSessionRailObserver = new MutationObserver(onRootClassChange);
  nativeSessionRailObserver.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["class", "style"],
  });
  window.addEventListener("strideterm:attachment-compose-open", requestAttachmentCompose);
  window.addEventListener("strideterm:attachment-targets", reportAttachmentTargets);
  window.addEventListener("strideterm:attachment-compose-result", handleAttachmentCompose);
  window.addEventListener("strideterm:attachment-compose-cancel", handleAttachmentComposeCancel);
  window.addEventListener("strideterm:voice-dictation-result", handleVoiceDictationResult);
  window.addEventListener("strideterm:voice-dictation-cancel", handleVoiceDictationCancel);
  // Before the autofill sweep, so a restored draft is already "touched" when it runs. This is the
  // path a background teardown and re-bootstrap comes back through: the page is new, the draft is
  // not.
  restoreDraft(targetSessionId.value);
  setTimeout(dropAutofilledValue, AUTOFILL_SETTLE_MS);
});

function postKeyboardAvailability(available: boolean) {
  try {
    window.StridetermViewport?.postMessage?.(JSON.stringify({ type: "keyboard-available", available }));
  } catch {
    // The browser has no native host.
  }
}

// Which session the CURRENT field contents belong to. A plain variable rather than a computed,
// because it has to change at an exact point inside the session-switch handler below: between
// clearing the outgoing session's text and restoring the incoming session's.
let draftOwner: string | null = targetSessionId.value;
// Set while the switch handler is rewriting the field, so its own clear/restore writes are not
// mistaken for the user typing.
let rewritingDraft = false;

// Every keystroke, stored against the session it belongs to. `flush: "sync"` matters: the default
// deferred flush would run these callbacks after the switch handler had finished, by which point
// "which session was this text typed at" is no longer answerable.
watch(
  draft,
  (value) => {
    if (rewritingDraft || !draftOwner) return;
    writeMobileInputDraft(draftOwner, value);
  },
  { flush: "sync" },
);

watch(targetSessionId, (sessionId, previousSessionId) => {
  postKeyboardAvailability(isWebClient(api) && !!sessionId);
  if (sessionId !== previousSessionId) {
    rewritingDraft = true;
    ignoreCompositionEnd.value = composing.value;
    valueAfterIgnoredComposition = "";
    draft.value = "";
    if (inputRef.value) inputRef.value.value = "";
    composing.value = false;
    submitAfterComposition.value = false;
    draftOwner = sessionId;
    multilineNotice.value = false;
    rewritingDraft = false;
    // The new session's own draft, if it has one. Empty is the ordinary case and leaves the field as
    // the lines above just left it.
    restoreDraft(sessionId);
  }
});

// Arrow keys use the normal-mode CSI sequences, matching the touch-scroll
// handler in terminal-controller.ts (alternate-buffer scroll emits the same
// "\x1b[A"/"\x1b[B"). Application-cursor-mode apps (vim, less, Claude Code)
// accept the CSI variants too, so no DECCKM tracking is needed here.
interface AccessoryKey {
  label: string;
  /** Longer label used when the key is rendered inside the ⋯ menu. */
  menuLabel?: string;
  seq: string;
  flushDraft: boolean;
  title: string;
}

const accessoryKeys: AccessoryKey[] = [
  {
    label: "Esc",
    seq: "\x1b",
    flushDraft: false,
    title: "Send Escape — cancels menus, prompts, and modes in TUI apps (vim, Claude Code, fzf…).",
  },
  {
    label: "Tab",
    seq: "\t",
    flushDraft: true,
    title: "Send Tab — shell completion, or next field in TUI apps.",
  },
  {
    label: "⇧Tab",
    seq: "\x1b[Z",
    flushDraft: true,
    title: "Send Shift+Tab — previous field in TUI apps; cycles permission modes in Claude Code.",
  },
  {
    label: "↑",
    seq: "\x1b[A",
    flushDraft: true,
    title: "Send Arrow Up — previous shell history entry, or move up in TUI menus.",
  },
  {
    label: "↓",
    seq: "\x1b[B",
    flushDraft: true,
    title: "Send Arrow Down — next shell history entry, or move down in TUI menus.",
  },
];
// Secondary keys live in the ⋯ menu — the left/right arrows moved here to free
// space on the top row, alongside less-frequent line-editing and control keys.
const menuKeys: AccessoryKey[] = [
  {
    label: "⌥↑",
    menuLabel: "⌥↑  Alt+Arrow Up (Codex)",
    seq: "\x1b[1;3A",
    flushDraft: true,
    title: "Send Alt+Arrow Up to the terminal.",
  },
  {
    label: "←",
    menuLabel: "←  Left",
    seq: "\x1b[D",
    flushDraft: true,
    title: "Send Arrow Left — move the cursor left on the command line.",
  },
  {
    label: "→",
    menuLabel: "→  Right",
    seq: "\x1b[C",
    flushDraft: true,
    title: "Send Arrow Right — move the cursor right on the command line.",
  },
  {
    label: "Home",
    menuLabel: "⇤  Home",
    seq: "\x1b[H",
    flushDraft: true,
    title: "Send Home — jump to the start of the line.",
  },
  {
    label: "End",
    menuLabel: "⇥  End",
    seq: "\x1b[F",
    flushDraft: true,
    title: "Send End — jump to the end of the line.",
  },
  {
    label: "^⇤",
    menuLabel: "^⇤  Ctrl+Home",
    seq: "\x1b[1;5H",
    flushDraft: true,
    title: "Send Ctrl+Home — jump to the top of the buffer or list in TUI apps.",
  },
  {
    label: "^⇥",
    menuLabel: "^⇥  Ctrl+End",
    seq: "\x1b[1;5F",
    flushDraft: true,
    title: "Send Ctrl+End — jump to the bottom of the buffer or list in TUI apps.",
  },
  {
    label: "^C",
    menuLabel: "^C  Ctrl+C  (interrupt)",
    seq: "\x03",
    flushDraft: false,
    title: "Send Ctrl+C — interrupt the running command or cancel the current input line.",
  },
  {
    label: "^U",
    menuLabel: "^U  Ctrl+U  (clear line)",
    seq: "\x15",
    flushDraft: false,
    title: "Send Ctrl+U — clear the current input line (deletes from the cursor back to the start).",
  },
  {
    label: "^R",
    menuLabel: "⌕  Ctrl+R  (history search)",
    seq: "\x12",
    flushDraft: false,
    title: "Send Ctrl+R — reverse history search in the shell.",
  },
  {
    label: "^L",
    menuLabel: "␌  Ctrl+L  (clear)",
    seq: "\x0c",
    flushDraft: false,
    title: "Send Ctrl+L — clear the screen.",
  },
];

const menuOpen = ref(false);
const helpKey = ref<AccessoryKey | null>(null);
const barRef = ref<HTMLElement | null>(null);
const railMetrics = ref({ width: 0, top: 0, height: 0, editorLeft: 0 });
const RAIL_CELL = 48;
const RAIL_GAP = 4;
const INLINE_KEY_WIDTH = 44;
const INLINE_KEY_GAP = 3;
const INLINE_MORE_WIDTH = 44;
const INLINE_COMPOSER_MIN_WIDTH = 180;
const INLINE_BAR_GAP = 4;
const INLINE_HORIZONTAL_PADDING = 8;
const RAIL_WIDTH = 56;
const RAIL_MIN_VISIBLE_KEYS = 1;
const LANDSCAPE_ORDER = [
  "Esc",
  "Tab",
  "⇧Tab",
  "←",
  "↑",
  "↓",
  "→",
  "^C",
  "Home",
  "End",
  "^⇤",
  "^⇥",
  "⌥↑",
  "^U",
  "^R",
  "^L",
];
const LANDSCAPE_PRIORITY_GROUPS = [
  ["Esc"],
  ["↑", "↓"],
  ["Tab"],
  ["←", "→"],
  ["⇧Tab"],
  ["^C"],
  ["Home", "End"],
  ["^⇤", "^⇥"],
  ["⌥↑"],
  ["^U"],
  ["^R"],
  ["^L"],
];
const landscapeKeysByLabel = new Map([...accessoryKeys, ...menuKeys].map((key) => [key.label, key]));
const LANDSCAPE_KEYS = LANDSCAPE_ORDER.map((label) => landscapeKeysByLabel.get(label)!);
const railRows = computed(() => Math.floor((railMetrics.value.height + RAIL_GAP) / RAIL_CELL));
const railKeyCapacity = computed(() => Math.max(0, railRows.value - 1));
const railLayout = computed(() => railMetrics.value.width >= 300 && railKeyCapacity.value >= RAIL_MIN_VISIBLE_KEYS);
const sideRailActive = computed(() => landscape.value && systemKeyboard.value && railLayout.value);
const inlineKeyCapacity = computed(() =>
  Math.max(
    0,
    Math.floor(
      (railMetrics.value.width -
        INLINE_COMPOSER_MIN_WIDTH -
        INLINE_BAR_GAP -
        INLINE_HORIZONTAL_PADDING -
        INLINE_MORE_WIDTH) /
        (INLINE_KEY_WIDTH + INLINE_KEY_GAP),
    ),
  ),
);
const landscapeVisibleKeys = computed(() => {
  let remaining = sideRailActive.value ? railKeyCapacity.value : inlineKeyCapacity.value;
  const selected = new Set<string>();
  for (const group of LANDSCAPE_PRIORITY_GROUPS) {
    if (group.length > remaining) continue;
    group.forEach((label) => selected.add(label));
    remaining -= group.length;
  }
  return LANDSCAPE_KEYS.filter((key) => selected.has(key.label));
});
const landscapeOverflowKeys = computed(() => LANDSCAPE_KEYS.filter((key) => !landscapeVisibleKeys.value.includes(key)));
const railStyle = computed(() => ({
  "--mobile-rail-top": `${railMetrics.value.top}px`,
  "--mobile-rail-height": `${railRows.value * RAIL_CELL - RAIL_GAP}px`,
  "--mobile-rail-rows": String(railRows.value),
  "--mobile-rail-width": `${RAIL_WIDTH}px`,
  "--mobile-editor-left": `${railMetrics.value.editorLeft}px`,
}));

function findTerminal(workspace: HTMLElement | null | undefined): HTMLElement | null {
  return (
    workspace?.querySelector<HTMLElement>(".workspace-pane--active .workspace-pane__body--terminal") ??
    workspace?.querySelector<HTMLElement>(".workspace-pane__body--terminal") ??
    null
  );
}

// The rail and the editor follow the whole pane stage, not the terminal pane:
// in a split the terminal can sit below a dashboard or beside another pane.
function findStage(workspace: HTMLElement, terminal: HTMLElement): HTMLElement {
  return (
    Array.from(workspace.children).find(
      (child): child is HTMLElement => child instanceof HTMLElement && child.contains(terminal),
    ) ?? terminal
  );
}

function updateRailMetrics(): void {
  const bar = barRef.value;
  const workspace = bar?.parentElement;
  const terminal = findTerminal(workspace);
  if (!bar || !workspace || !terminal) {
    railMetrics.value = { width: 0, top: 0, height: 0, editorLeft: 0 };
    return;
  }
  const workspaceRect = workspace.getBoundingClientRect();
  const stageRect = findStage(workspace, terminal).getBoundingClientRect();
  const barRect = bar.getBoundingClientRect();
  const editorTop =
    barRect.bottom - (bar.querySelector(".mobile-input-bar__row")?.getBoundingClientRect().height ?? 48);
  const end = Math.min(stageRect.bottom, editorTop - RAIL_GAP);
  railMetrics.value = {
    width: workspaceRect.width,
    top: Math.max(0, stageRect.top - barRect.top),
    height: Math.max(0, end - stageRect.top),
    editorLeft: Math.max(0, stageRect.left - workspaceRect.left),
  };
}

const KEY_HELP_HOLD_MS = 500;
const KEY_HELP_MOVE_TOLERANCE = 10;
let keyHelpTimer: ReturnType<typeof setTimeout> | undefined;
let keyHelpPointerId: number | undefined;
let keyHelpStart: { x: number; y: number } | undefined;
let keyHelpKey: AccessoryKey | undefined;
let suppressKeyClick = false;
let suppressClickTimer: ReturnType<typeof setTimeout> | undefined;

function clearKeyHelpHold(): void {
  if (keyHelpTimer) clearTimeout(keyHelpTimer);
  keyHelpTimer = undefined;
  keyHelpPointerId = undefined;
  keyHelpStart = undefined;
  keyHelpKey = undefined;
}

function startKeyHelp(key: AccessoryKey, event: PointerEvent): void {
  if (event.pointerType !== "touch" && event.pointerType !== "pen") return;
  clearKeyHelpHold();
  if (suppressClickTimer) clearTimeout(suppressClickTimer);
  suppressClickTimer = undefined;
  suppressKeyClick = false;
  keyHelpPointerId = event.pointerId;
  keyHelpStart = { x: event.clientX, y: event.clientY };
  keyHelpKey = key;
  keyHelpTimer = setTimeout(() => {
    if (keyHelpPointerId === event.pointerId && keyHelpKey === key) {
      helpKey.value = key;
      suppressKeyClick = true;
    }
    keyHelpTimer = undefined;
  }, KEY_HELP_HOLD_MS);
}

function moveKeyHelp(event: PointerEvent): void {
  if (event.pointerId !== keyHelpPointerId || !keyHelpStart) return;
  if (
    Math.abs(event.clientX - keyHelpStart.x) > KEY_HELP_MOVE_TOLERANCE ||
    Math.abs(event.clientY - keyHelpStart.y) > KEY_HELP_MOVE_TOLERANCE
  ) {
    if (keyHelpKey && helpKey.value?.label === keyHelpKey.label) dismissKeyHelp();
    if (keyHelpTimer) clearTimeout(keyHelpTimer);
    keyHelpTimer = undefined;
    keyHelpStart = undefined;
    keyHelpKey = undefined;
    suppressKeyClick = true;
  }
}

function armSuppressedClickExpiry(): void {
  if (suppressClickTimer) clearTimeout(suppressClickTimer);
  suppressClickTimer = setTimeout(() => {
    suppressKeyClick = false;
    suppressClickTimer = undefined;
  }, 800);
}

function endKeyHelp(event: PointerEvent): void {
  if (event.pointerId !== keyHelpPointerId) return;
  clearKeyHelpHold();
  if (suppressKeyClick) armSuppressedClickExpiry();
}

function cancelKeyHelp(event?: PointerEvent): void {
  if (event && event.pointerId !== keyHelpPointerId) return;
  const preserveSuppression = event?.type === "pointercancel" && suppressKeyClick;
  if (event?.type === "pointercancel") dismissKeyHelp();
  clearKeyHelpHold();
  if (suppressClickTimer) clearTimeout(suppressClickTimer);
  suppressClickTimer = undefined;
  if (preserveSuppression) armSuppressedClickExpiry();
  else suppressKeyClick = false;
}

function onKeyClick(key: AccessoryKey): void {
  if (suppressKeyClick) {
    suppressKeyClick = false;
    if (suppressClickTimer) clearTimeout(suppressClickTimer);
    suppressClickTimer = undefined;
    return;
  }
  dismissKeyHelp();
  sendKey(key);
}

function onMenuKeyClick(key: AccessoryKey): void {
  if (suppressKeyClick) {
    suppressKeyClick = false;
    if (suppressClickTimer) clearTimeout(suppressClickTimer);
    suppressClickTimer = undefined;
    return;
  }
  dismissKeyHelp();
  sendMenuKey(key);
}

function dismissKeyHelp(): void {
  helpKey.value = null;
}

let railResizeObserver: ResizeObserver | undefined;
function observeRailGeometry(): void {
  railResizeObserver?.disconnect();
  if (!barRef.value || typeof ResizeObserver === "undefined") {
    updateRailMetrics();
    return;
  }
  railResizeObserver = new ResizeObserver(updateRailMetrics);
  railResizeObserver.observe(barRef.value);
  const workspace = barRef.value.parentElement;
  const terminal = findTerminal(workspace);
  if (workspace) railResizeObserver.observe(workspace);
  if (workspace && terminal) railResizeObserver.observe(findStage(workspace, terminal));
  updateRailMetrics();
}

watch([landscape, targetSessionId], async () => {
  await nextTick();
  observeRailGeometry();
});

const MAX_ATTACHMENT_FILES = 10;

type AttachmentComposeRequest = {
  requestId: string;
  maxAttachments: number;
  profileId: string;
  workspaceId: string;
  sessionId: string;
  draft: string;
  selectionStart: number;
  selectionEnd: number;
  sessionLabel?: string;
  workspaceLabel?: string;
};
type AttachmentComposeResult = AttachmentComposeRequest & {
  path?: string;
  paths?: string[];
  prompt: string;
  action: "insert" | "send";
};
type HostBridge = { postMessage?: (message: string) => void };
const hostAvailable = computed(() => typeof getHost()?.postMessage === "function");
const attachmentPending = ref<AttachmentComposeRequest | null>(null);
const completedAttachmentRequests = new Map<string, { ok: boolean; fingerprint: string }>();
function rememberAttachmentResult(requestId: string, result: { ok: boolean; fingerprint: string }): void {
  completedAttachmentRequests.set(requestId, result);
  if (completedAttachmentRequests.size > 100)
    completedAttachmentRequests.delete(completedAttachmentRequests.keys().next().value!);
}
function attachmentFingerprint(result: Partial<AttachmentComposeResult>): string {
  return JSON.stringify([
    result.profileId,
    result.workspaceId,
    result.sessionId,
    result.path,
    result.paths,
    result.prompt,
    result.action,
  ]);
}
function getHost(): HostBridge | undefined {
  return (window as unknown as Record<string, unknown>).StridetermHost as HostBridge | undefined;
}
function postAttachmentAck(requestId: string, ok: boolean, error?: string): void {
  try {
    getHost()?.postMessage?.(
      JSON.stringify({ type: "attachment-compose-ack", requestId, ok, ...(error ? { error } : {}) }),
    );
  } catch {
    // The native host may disappear while its picker is open.
  }
}
function requestId(): string {
  if (typeof crypto?.randomUUID === "function") return crypto.randomUUID();
  const bytes = new Uint8Array(16);
  crypto?.getRandomValues?.(bytes);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  return [...bytes]
    .map(
      (byte, index) =>
        `${index === 4 || index === 6 || index === 8 || index === 10 ? "-" : ""}${byte.toString(16).padStart(2, "0")}`,
    )
    .join("");
}
function currentProfileId(): string {
  return store.myActiveProfileId || "default";
}
function reportAttachmentTargets(event: Event): void {
  const detail = (event as CustomEvent).detail;
  if (!detail || typeof detail !== "object" || !isWebClient(api)) return;
  const tabs = store.workspaceTabs as Array<{ id: string; type: string; title?: string; borrowed?: boolean }>;
  const workspace = store.payload?.workspace as {
    workspace?: { id: string };
    sessions?: Array<{ sessionId: string }>;
  } | null;
  const workspaceId = workspace?.workspace?.id;
  if (!workspaceId) {
    detail.targets = [];
    return;
  }
  const prefix = `${workspaceId}:`;
  const sessions = new Set(workspace?.sessions?.map((session) => session.sessionId));
  detail.targets = tabs
    .filter(
      (tab) =>
        tab.type === "terminal" &&
        !tab.borrowed &&
        sessions.has(tab.id) &&
        tab.id.startsWith(prefix) &&
        tab.id.length > prefix.length &&
        originWorkspaceIdFor(tab.id) === workspaceId,
    )
    .map((tab) => ({ panelId: tab.id.slice(prefix.length), title: tab.title, workspaceId }));
}
function requestAttachmentCompose(event?: Event): void {
  menuOpen.value = false;
  if (composing.value || attachmentPending.value) return;
  const sessionId = targetSessionId.value;
  const requestedSession = (event as CustomEvent | undefined)?.detail?.sessionId;
  if (requestedSession !== undefined && requestedSession !== sessionId) return;
  const host = getHost();
  if (!sessionId || typeof host?.postMessage !== "function") return;
  const workspaceId = originWorkspaceIdFor(sessionId);
  const sessionWorkspaceId = sessionId.slice(0, sessionId.indexOf(":"));
  if (workspaceId !== sessionWorkspaceId) {
    toast("Attachment unavailable", "Attachments are unavailable for a borrowed terminal tab.", "error");
    return;
  }
  const workspace = (
    store.payload?.appState?.workspaces as Array<{ id: string; name?: string; profileId?: string }> | undefined
  )?.find((entry) => entry.id === workspaceId && (entry.profileId || "default") === currentProfileId());
  const input = inputRef.value;
  const value = draft.value;
  const start = Math.max(0, Math.min(input?.selectionStart ?? value.length, value.length));
  const end = Math.max(start, Math.min(input?.selectionEnd ?? start, value.length));
  const request: AttachmentComposeRequest = {
    requestId: requestId(),
    maxAttachments: MAX_ATTACHMENT_FILES,
    profileId: currentProfileId(),
    workspaceId,
    sessionId,
    draft: value,
    selectionStart: start,
    selectionEnd: end,
    sessionLabel: (store.workspaceTabs as Array<{ id: string; title?: string }>).find((tab) => tab.id === sessionId)
      ?.title,
    workspaceLabel: workspace?.name,
  };
  attachmentPending.value = request;
  try {
    host.postMessage(JSON.stringify({ type: "attachment-compose", ...request }));
  } catch {
    attachmentPending.value = null;
    toast("Attachment unavailable", "The native file picker could not be opened.", "error");
  }
}
function validAttachmentPath(path: unknown): path is string {
  if (typeof path !== "string") return false;
  const match = path.match(
    /^\.strideterm\/attachments\/[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\/([^/\\\x00-\x1f\x7f]+)$/i,
  );
  return !!match && match[1] !== "." && match[1] !== "..";
}
function attachmentPaths(result: Partial<AttachmentComposeResult>, maxFiles: number): string[] | null {
  if (result.path !== undefined && result.paths !== undefined) return null;
  if (result.paths !== undefined) {
    return Array.isArray(result.paths) &&
      result.paths.length >= 1 &&
      result.paths.length <= maxFiles &&
      Array.from(result.paths).every(validAttachmentPath)
      ? result.paths
      : null;
  }
  return validAttachmentPath(result.path) ? [result.path] : null;
}
function normalizeAttachmentPrompt(prompt: string): string | null {
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(prompt)) return null;
  return prompt.replace(/[\r\n]+/g, " ");
}
function quotedAttachment(path: string): string {
  return JSON.stringify(path);
}
function mergeAttachment(value: string, start: number, end: number, paths: string[]): string {
  const quoted = paths.map(quotedAttachment).join(" ");
  const before = value.slice(0, start);
  const after = value.slice(end);
  return `${before}${before && !/\s$/.test(before) ? " " : ""}${quoted}${after && !/^\s/.test(after) ? " " : ""}${after}`;
}
function setDraftFromAttachment(value: string): void {
  ignoreCompositionEnd.value = composing.value;
  composing.value = false;
  submitAfterComposition.value = false;
  draft.value = value;
  valueAfterIgnoredComposition = value;
  if (inputRef.value) inputRef.value.value = value;
  touched.value = true;
}
function handleAttachmentCompose(event: Event): void {
  const detail = (event as CustomEvent<unknown>).detail;
  if (!detail || typeof detail !== "object") return;
  const result = detail as Partial<AttachmentComposeResult>;
  const requestIdValue = result.requestId;
  if (typeof requestIdValue !== "string") return;
  const completed = completedAttachmentRequests.get(requestIdValue);
  if (completed !== undefined) {
    postAttachmentAck(requestIdValue, completed.fingerprint === attachmentFingerprint(result) && completed.ok);
    return;
  }
  const pending = attachmentPending.value;
  if (!pending || requestIdValue !== pending.requestId) return;
  const current = draft.value;
  const resultTargetMatches =
    result.profileId === pending.profileId &&
    result.workspaceId === pending.workspaceId &&
    result.sessionId === pending.sessionId;
  const targetStillCurrent =
    resultTargetMatches &&
    targetSessionId.value === pending.sessionId &&
    current === pending.draft &&
    currentProfileId() === pending.profileId &&
    originWorkspaceIdFor(pending.sessionId) === pending.workspaceId;
  const normalizedPrompt = typeof result.prompt === "string" ? normalizeAttachmentPrompt(result.prompt) : null;
  const paths = attachmentPaths(result, pending.maxAttachments);
  const ok =
    targetStillCurrent &&
    paths !== null &&
    normalizedPrompt !== null &&
    (result.action === "insert" || result.action === "send");
  if (!ok) {
    rememberAttachmentResult(requestIdValue, { ok: false, fingerprint: attachmentFingerprint(result) });
    attachmentPending.value = null;
    postAttachmentAck(requestIdValue, false, "Attachment target or draft changed");
    return;
  }
  const prompt = normalizedPrompt!;
  const selectedPaths = paths!;
  const value =
    prompt === pending.draft
      ? mergeAttachment(prompt, pending.selectionStart, pending.selectionEnd, selectedPaths)
      : `${prompt}${prompt && !/\s$/.test(prompt) ? " " : ""}${selectedPaths.map(quotedAttachment).join(" ")}`;
  attachmentPending.value = null;
  setDraftFromAttachment(value);
  try {
    if (result.action === "send") sendComposed();
    rememberAttachmentResult(requestIdValue, { ok: true, fingerprint: attachmentFingerprint(result) });
    postAttachmentAck(requestIdValue, true);
    if (result.action === "insert") void focusComposer();
  } catch {
    rememberAttachmentResult(requestIdValue, { ok: false, fingerprint: attachmentFingerprint(result) });
    postAttachmentAck(requestIdValue, false, "Unable to apply attachment");
  }
}
function handleAttachmentComposeCancel(event: Event): void {
  const detail = (event as CustomEvent<{ requestId?: unknown }>).detail;
  if (detail?.requestId === attachmentPending.value?.requestId) attachmentPending.value = null;
}

// Voice dictation: the phone app's speech recognizer returns text into this field
// for the user to review. Nothing here sends — the result only ever edits the draft.
// The phone announces support by a class on <html>; the observer keeps it current.
function readVoiceCapability(): boolean {
  return document.documentElement.classList.contains("native-voice-dictation");
}
const voiceCapable = ref(readVoiceCapability());
const voiceAvailable = computed(() => hostAvailable.value && voiceCapable.value);
function onRootClassChange(): void {
  updateNativeSessionRail();
  voiceCapable.value = readVoiceCapability();
}
type VoiceDictationRequest = {
  requestId: string;
  sessionId: string;
  draft: string;
  selectionStart: number;
  selectionEnd: number;
};
const voicePending = ref<VoiceDictationRequest | null>(null);
const VOICE_DICTATION_TIMEOUT_MS = 5 * 60 * 1000; // safety valve so the button can never stay stuck
const VOICE_DICTATION_MAX_CHARS = 4000;
let voiceTimer: ReturnType<typeof setTimeout> | undefined;

function clearVoicePending(): void {
  voicePending.value = null;
  clearTimeout(voiceTimer);
  voiceTimer = undefined;
}
function sanitizeDictation(text: string): string {
  return Array.from(text.replace(/[\x00-\x1f\x7f-\x9f]+/g, " ").trim())
    .slice(0, VOICE_DICTATION_MAX_CHARS)
    .join("");
}
function requestVoiceDictation(): void {
  if (voicePending.value) return;
  const sessionId = targetSessionId.value;
  const host = getHost();
  if (!sessionId || typeof host?.postMessage !== "function") return;
  // Read the caret before any in-flight composition is committed, since writing
  // the value can move it. Same commit dance as insertSlash().
  const input = inputRef.value;
  const rawValue = composing.value ? (input?.value ?? draft.value) : draft.value;
  const start = Math.max(0, Math.min(input?.selectionStart ?? rawValue.length, rawValue.length));
  const end = Math.max(start, Math.min(input?.selectionEnd ?? start, rawValue.length));
  ignoreCompositionEnd.value = composing.value;
  composing.value = false;
  submitAfterComposition.value = false;
  draft.value = rawValue;
  valueAfterIgnoredComposition = draft.value;
  if (input) input.value = draft.value;
  const request: VoiceDictationRequest = {
    requestId: requestId(),
    sessionId,
    draft: draft.value,
    selectionStart: start,
    selectionEnd: end,
  };
  menuOpen.value = false;
  voicePending.value = request;
  try {
    host.postMessage(JSON.stringify({ type: "voice-dictation", requestId: request.requestId }));
  } catch {
    clearVoicePending();
    toast("Voice input unavailable", "The phone's speech recognition could not be started.", "error");
    return;
  }
  clearTimeout(voiceTimer);
  voiceTimer = setTimeout(() => {
    if (voicePending.value?.requestId === request.requestId) clearVoicePending();
  }, VOICE_DICTATION_TIMEOUT_MS);
}
function handleVoiceDictationResult(event: Event): void {
  const detail = (event as CustomEvent<unknown>).detail;
  if (!detail || typeof detail !== "object") return;
  const { requestId: resultId, text } = detail as { requestId?: unknown; text?: unknown };
  const pending = voicePending.value;
  if (!pending || typeof resultId !== "string" || resultId !== pending.requestId) return;
  clearVoicePending();
  if (targetSessionId.value !== pending.sessionId) {
    toast("Dictation discarded", "The active terminal changed while you were speaking.");
    return;
  }
  const spoken = sanitizeDictation(String(text ?? ""));
  if (!spoken) return;
  const current = draft.value;
  let value: string;
  let caret: number;
  if (current === pending.draft) {
    const before = current.slice(0, pending.selectionStart);
    const after = current.slice(pending.selectionEnd);
    const lead = before && !/\s$/.test(before) ? " " : "";
    const trail = after && !/^\s/.test(after) ? " " : "";
    value = `${before}${lead}${spoken}${trail}${after}`;
    caret = before.length + lead.length + spoken.length;
  } else {
    const lead = current && !/\s$/.test(current) ? " " : "";
    value = `${current}${lead}${spoken}`;
    caret = value.length;
  }
  setDraftFromAttachment(value);
  void nextTick(() => {
    // No focus() here: on a phone only a direct tap may open the keyboard.
    inputRef.value?.setSelectionRange(caret, caret);
  });
}
function handleVoiceDictationCancel(event: Event): void {
  const detail = (event as CustomEvent<{ requestId?: unknown; reason?: unknown }> | undefined)?.detail;
  const pending = voicePending.value;
  if (!pending || detail?.requestId !== pending.requestId) return;
  clearVoicePending();
  if (detail?.reason === "unavailable") {
    toast("Voice input unavailable", "This phone has no speech recognition service.", "error");
  } else if (detail?.reason === "error") {
    toast("Voice input failed", "Speech recognition didn't return any text. Try again.", "error");
  }
}
function toggleMenu(): void {
  dismissKeyHelp();
  menuOpen.value = !menuOpen.value;
  if (menuOpen.value && landscape.value && systemKeyboard.value) inputRef.value?.blur();
}

/**
 * Workspace whose UI this write came from — the backend credits it with
 * `lastWorkedAt` after validating the claim. Same rule as the desktop
 * terminal store: an attached task's Primary tab belongs to the task
 * workspace, not to the source workspace that owns the session.
 */
function originWorkspaceIdFor(sessionId: string): string {
  const payload = store.payload;
  return resolveInputOriginWorkspaceId(
    payload?.appState?.workspaces,
    (payload?.taskRunner as CompanionPrimaryTaskRunner) || null,
    sessionId,
  );
}

function writeTerminal(sessionId: string, data: string): void {
  api?.writeTerminal(sessionId, data, originWorkspaceIdFor(sessionId));
}

function sendData(data: string): void {
  if (!targetSessionId.value) return;
  // The composer writes straight to the transport (no xterm instance on
  // mobile), so it has to report engagement itself.
  notifications.resolveByEngagement(targetSessionId.value, data);
  writeTerminal(targetSessionId.value, data);
}

// Accessory keys use @mousedown.prevent so tapping them never steals focus:
// if the composer input is focused the on-screen keyboard stays open, and if
// it isn't, pressing Esc/arrows doesn't pop the keyboard up.
function sendKey(key: AccessoryKey): void {
  const currentDraft = composing.value ? (inputRef.value?.value ?? draft.value) : draft.value;
  ignoreCompositionEnd.value = composing.value;
  valueAfterIgnoredComposition = "";
  composing.value = false;
  submitAfterComposition.value = false;
  sendData((key.flushDraft ? currentDraft : "") + key.seq);
  draft.value = "";
  if (inputRef.value) inputRef.value.value = "";
}

function sendMenuKey(key: AccessoryKey): void {
  menuOpen.value = false;
  sendKey(key);
}

// Insert "/" into the draft so the user can build an agent slash command
// (e.g. "/help") in the field and send it with ⏎. Mirrors the paste dance so
// an in-flight IME composition can't clobber the inserted character. Deliberately
// does not focus the field: on a phone only a direct tap in the editor may open
// the software keyboard.
function insertSlash(): void {
  const current = composing.value ? (inputRef.value?.value ?? draft.value) : draft.value;
  ignoreCompositionEnd.value = composing.value;
  composing.value = false;
  submitAfterComposition.value = false;
  draft.value = current + "/";
  valueAfterIgnoredComposition = draft.value;
  if (inputRef.value) inputRef.value.value = draft.value;
  menuOpen.value = false;
  touched.value = true;
}

// Quick full slash commands. Unlike the "/" insert, these REPLACE the draft with
// the complete command, ready to send with ⏎ (or to extend first, e.g.
// "/model opus"). Replacing avoids producing an invalid "text/clear" — a
// deliberate command tap wins over a stray draft.
const slashCommands = ["/clear", "/model", "/usage", "/status"];
function setSlashCommand(cmd: string): void {
  ignoreCompositionEnd.value = composing.value;
  composing.value = false;
  submitAfterComposition.value = false;
  draft.value = cmd;
  valueAfterIgnoredComposition = draft.value;
  if (inputRef.value) inputRef.value.value = draft.value;
  menuOpen.value = false;
  touched.value = true;
}

// Copy the visible terminal screen to the clipboard. Selecting text by hand is
// painful on touch, and what's on screen is almost always the agent's latest
// answer. The clipboard write runs synchronously inside the click gesture so
// the browser's transient-activation requirement is met on the remote web
// client (same constraint as copy-on-select in terminal-controller.ts).
async function copyScreen(): Promise<void> {
  menuOpen.value = false;
  const sessionId = targetSessionId.value;
  if (!sessionId) return;
  const text = termStore.getVisibleTerminalText(sessionId);
  if (!text) {
    toast("Nothing to copy", "The terminal screen is empty.");
    return;
  }
  try {
    await navigator.clipboard.writeText(text);
    toast("Copied", "The visible terminal screen is on the clipboard.");
  } catch {
    toast("Copy failed", "The browser blocked clipboard access.", "error");
  }
}

// Open the "Select text" panel for the terminal this bar writes to. Uses the
// SAME target derivation as every other action here (a borrowed Companion
// Primary writes to another workspace's session, and the snapshot has to come
// from that one), and lets the store do the profile check.
function selectText(): void {
  menuOpen.value = false;
  const sessionId = targetSessionId.value;
  if (!sessionId) return;
  if (!termStore.requestTextSelection(sessionId)) {
    toast("Can't select text", "That terminal isn't available right now.", "error");
  }
}

function sendComposed(): void {
  if (composing.value) {
    submitAfterComposition.value = true;
    return;
  }
  const sessionId = targetSessionId.value;
  if (!sessionId) return;
  const text = draft.value;
  if (/[\r\n]/.test(text) && !multilineNotice.value && termStore.isBracketedPasteEnabled(sessionId) !== true) {
    multilineNotice.value = true;
    return;
  }
  multilineNotice.value = false;
  notifications.resolveByEngagement(sessionId, text || "\r");
  // Keep whitespace intact. The backend queues text and Enter as one submit
  // operation so a closed session cannot receive a delayed ghost Enter.
  api?.submitTerminal(sessionId, text, originWorkspaceIdFor(sessionId));
  draft.value = "";
  finishSending();
}

function resizeInput(): void {
  const input = inputRef.value;
  if (!input) return;
  input.style.height = "auto";
  const styles = getComputedStyle(input);
  const lineHeight = Number.parseFloat(styles.lineHeight) || 22;
  const padding = (Number.parseFloat(styles.paddingTop) || 0) + (Number.parseFloat(styles.paddingBottom) || 0);
  const border = (Number.parseFloat(styles.borderTopWidth) || 0) + (Number.parseFloat(styles.borderBottomWidth) || 0);
  const availableHeight = window.visualViewport?.height ?? window.innerHeight;
  const maxHeight = Math.max(
    lineHeight + padding + border,
    Math.floor(availableHeight * (editorExpanded.value ? 0.55 : 0.25)),
  );
  input.style.maxHeight = `${maxHeight}px`;
  input.style.height = `${Math.min(input.scrollHeight, maxHeight)}px`;
}

watch(draft, () => {
  multilineNotice.value = false;
  void nextTick(resizeInput);
});

function onInputKeydown(event: KeyboardEvent): void {
  if (event.key !== "Enter") return;
  if (event.ctrlKey || event.metaKey) {
    event.preventDefault();
    sendComposed();
    return;
  }
  if (editorExpanded.value || event.shiftKey || event.altKey || event.isComposing || composing.value) return;
  event.preventDefault();
  sendComposed();
}

function handleCompositionStart(): void {
  ignoreCompositionEnd.value = false;
  composing.value = true;
}

// Paste never writes to the PTY directly — the clipboard text lands in the
// draft so the user can review and edit it before sending. An active IME
// composition is force-committed first (same dance as sendKey), so the late
// compositionend can't clobber the merged draft.
async function pasteFromClipboard(): Promise<void> {
  menuOpen.value = false;
  let text = "";
  try {
    text = (await navigator.clipboard?.readText()) ?? "";
  } catch {
    // Insecure origin or permission denied — the field still accepts the
    // platform's long-press paste menu.
  }
  const current = composing.value ? (inputRef.value?.value ?? draft.value) : draft.value;
  ignoreCompositionEnd.value = composing.value;
  composing.value = false;
  submitAfterComposition.value = false;
  draft.value = current + text;
  valueAfterIgnoredComposition = draft.value;
  // Set the element directly: Vue's v-model skips view updates while the
  // browser still considers the composition active.
  if (inputRef.value) inputRef.value.value = draft.value;
  touched.value = true;
}

function handleCompositionEnd(event: CompositionEvent): void {
  if (ignoreCompositionEnd.value) {
    ignoreCompositionEnd.value = false;
    (event.target as HTMLInputElement).value = valueAfterIgnoredComposition;
    draft.value = valueAfterIgnoredComposition;
    return;
  }
  composing.value = false;
  draft.value = (event.target as HTMLInputElement).value;
  if (!submitAfterComposition.value) return;
  submitAfterComposition.value = false;
  nextTick(sendComposed);
}

function collapse(): void {
  keyboardFocusGeneration++;
  inputRef.value?.blur();
  menuOpen.value = false;
  if (landscape.value) {
    landscapeExpanded.value = false;
    return;
  }
  collapsed.value = true;
  writeMobileInputBarCollapsed(true);
}

async function expand(): Promise<void> {
  if (landscape.value) {
    landscapeExpanded.value = true;
    await nextTick();
    if (systemKeyboard.value) inputRef.value?.focus({ preventScroll: true });
    return;
  }
  collapsed.value = false;
  writeMobileInputBarCollapsed(false);
  // Expanding is a layout action, not an intent to type. Leaving focus alone
  // prevents Android/iOS from opening the keyboard until the user taps the
  // editor itself.
}
</script>
