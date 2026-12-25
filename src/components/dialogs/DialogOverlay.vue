<template>
  <Teleport to="body">
    <div
      v-for="(layer, index) in layers"
      v-show="index === layers.length - 1"
      :key="layer.id"
      :ref="index === layers.length - 1 ? setOverlayRef : undefined"
      class="overlay"
      :class="{ 'overlay--inactive': index !== layers.length - 1 }"
      :aria-hidden="index !== layers.length - 1 || hasDecision"
      :inert="index !== layers.length - 1 || hasDecision"
      :tabindex="index === layers.length - 1 ? -1 : undefined"
      @focusin.capture="handleOverlayFocusIn"
      @mousedown.capture="index === layers.length - 1 && handleOverlayPointerDown($event)"
      @pointerdown.capture="
        index === layers.length - 1 && releaseTerminalKeyboardCapture(testTerminalAt($event.target))
      "
    >
      <component
        :is="dialogFor(layer.name)"
        v-if="dialogFor(layer.name)"
        :ref="(component: unknown) => setLayerRef(layer.id, component)"
        v-bind="layer.props"
      />
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent, watch, nextTick, onBeforeUnmount, ref } from "vue";
import { useAppStore } from "../../stores/app.js";
import { useSshStore } from "../../stores/ssh.js";

const DIALOGS = {
  AgentHandoffDialog: defineAsyncComponent(() => import("./AgentHandoffDialog.vue")),
  CommandOutputDialog: defineAsyncComponent(() => import("./CommandOutputDialog.vue")),
  TextInputDialog: defineAsyncComponent(() => import("./TextInputDialog.vue")),
  AutomationDialog: defineAsyncComponent(() => import("./AutomationDialog.vue")),
  WorktreeDialog: defineAsyncComponent(() => import("./WorktreeDialog.vue")),
  TextAreaDialog: defineAsyncComponent(() => import("./TextAreaDialog.vue")),
  EditTabDialog: defineAsyncComponent(() => import("./EditTabDialog.vue")),
  HelpDialog: defineAsyncComponent(() => import("./HelpDialog.vue")),
  NewWorkspacePicker: defineAsyncComponent(() => import("./NewWorkspacePicker.vue")),
  WorkspaceDialog: defineAsyncComponent(() => import("./WorkspaceDialog.vue")),
  GroupDialog: defineAsyncComponent(() => import("./GroupDialog.vue")),
  ReviewAgentPreparationDialog: defineAsyncComponent(() => import("./ReviewAgentPreparationDialog.vue")),
  CompanionAgentDialog: defineAsyncComponent(() => import("./CompanionAgentDialog.vue")),
  ProfilesDialog: defineAsyncComponent(() => import("./ProfilesDialog.vue")),
  PeerConnectDialog: defineAsyncComponent(() => import("../peers/PeerConnectDialog.vue")),
  HostFolderBrowser: defineAsyncComponent(() => import("../peers/HostFolderBrowser.vue")),
  ConnectionDialog: defineAsyncComponent(() => import("./ConnectionDialog.vue")),
  AzurePipelineRunDialog: defineAsyncComponent(() => import("./AzurePipelineRunDialog.vue")),
  QuickFixWizardDialog: defineAsyncComponent(() => import("./QuickFixWizardDialog.vue")),
  JiraUpdateDialog: defineAsyncComponent(() => import("./JiraUpdateDialog.vue")),
  GitHubIssueDetailDialog: defineAsyncComponent(() => import("./GitHubIssueDetailDialog.vue")),
  BusyOverlay: defineAsyncComponent(() => import("./BusyOverlay.vue")),
  TaskHookCheckDialog: defineAsyncComponent(() => import("./TaskHookCheckDialog.vue")),
  TaskRecoveryDialog: defineAsyncComponent(() => import("./TaskRecoveryDialog.vue")),
  GitCommitInfoDialog: defineAsyncComponent(() => import("./GitCommitInfoDialog.vue")),
  RemoteAccessDialog: defineAsyncComponent(() => import("./RemoteAccessDialog.vue")),
  NewWindowModal: defineAsyncComponent(() => import("./NewWindowModal.vue")),
  ConfirmDialog: defineAsyncComponent(() => import("./ConfirmDialog.vue")),
  SftpConflictDialog: defineAsyncComponent(() => import("./SftpConflictDialog.vue")),
  SftpDownloadTargetDialog: defineAsyncComponent(() => import("./SftpDownloadTargetDialog.vue")),
  PromptDialog: defineAsyncComponent(() => import("./PromptDialog.vue")),
  CreatePullRequestDialog: defineAsyncComponent(() => import("./CreatePullRequestDialog.vue")),
  TerminalTextSelectionDialog: defineAsyncComponent(() => import("./TerminalTextSelectionDialog.vue")),
  SshHostsDialog: defineAsyncComponent(() => import("../ssh/SshHostsDialog.vue")),
  SshHostEditor: defineAsyncComponent(() => import("../ssh/SshHostEditor.vue")),
  SshKeyManager: defineAsyncComponent(() => import("../ssh/SshKeyManager.vue")),
  SshKeyTransferDialog: defineAsyncComponent(() => import("../ssh/SshKeyTransferDialog.vue")),
  SshKeyGenerateDialog: defineAsyncComponent(() => import("../ssh/SshKeyGenerateDialog.vue")),
  SshKeyImportDialog: defineAsyncComponent(() => import("../ssh/SshKeyImportDialog.vue")),
  SshCertImportDialog: defineAsyncComponent(() => import("../ssh/SshCertImportDialog.vue")),
  SshSecurityDialog: defineAsyncComponent(() => import("../ssh/SshSecurityDialog.vue")),
  SshConnectionTestDialog: defineAsyncComponent(() => import("../ssh/SshConnectionTestDialog.vue")),
  // SshAuthPrompt and SshHostKeyWarning are rendered directly from App.vue
  // (driven by backend events, not openDialog), so they aren't in this map.
};

const store = useAppStore();
const sshStore = useSshStore();
const overlayRef = ref<HTMLElement | null>(null);
const layerRefs = new Map<number, { requestClose?: () => void }>();
const hasDecision = computed(() => Boolean(sshStore.authPrompt || sshStore.hostKeyWarning));
let previousStackLength = store.dialogLayers.length;

const layers = computed(() => {
  if (!store.overlay) return [];
  // Settings is a workspace view hosted by App.vue. Its own settings layer stays
  // in the stack so nested dialogs can return to it, but it is not a modal here.
  const stack = store.dialogLayers.filter((layer) => layer.name !== "SettingsDialog");
  if (!stack.length && store.overlay === "SettingsDialog") return [];
  if (!stack.length) return [{ id: -1, name: store.overlay, props: store.overlayProps }];
  const top = stack.at(-1)!;
  if (store.overlay !== top.name) {
    return [...stack, { id: -1_000_000 - top.id, name: store.overlay, props: store.overlayProps }];
  }
  return [...stack.slice(0, -1), { ...top, props: store.overlayProps }];
});

function dialogFor(name: string) {
  return (DIALOGS as Record<string, ReturnType<typeof defineAsyncComponent> | undefined>)[name] ?? null;
}

function setOverlayRef(element: unknown) {
  overlayRef.value = element instanceof HTMLElement ? element : null;
}

function setLayerRef(layerId: number, component: unknown) {
  if (component && typeof component === "object" && "$el" in component) {
    layerRefs.set(layerId, component as { requestClose?: () => void });
  } else {
    layerRefs.delete(layerId);
  }
}

function releaseTerminalKeyboardCapture(preserve?: Element | null) {
  for (const textarea of document.querySelectorAll(".xterm-helper-textarea")) {
    if (!preserve?.contains(textarea)) (textarea as HTMLElement).blur();
  }
}

function testTerminalAt(target: EventTarget | null): Element | null {
  if (hasDecision.value || !(target instanceof Node)) return null;
  const activeTest = overlayRef.value?.querySelector(".ssh-connection-test, .review-agent-preparation-dialog");
  const terminal = activeTest?.querySelector(
    ".ssh-connection-test__terminal, .review-agent-preparation-dialog__terminal",
  );
  return terminal?.contains(target) ? terminal : null;
}

function handleOverlayFocusIn(event: FocusEvent) {
  releaseTerminalKeyboardCapture(testTerminalAt(event.target));
}

function requestHostWindowFocus() {
  window.focus();
  const api = (window as unknown as { strideterm?: { focusWindow?: () => Promise<unknown> } }).strideterm;
  void api?.focusWindow?.().catch(() => {});
}

function findEditableTarget(target: EventTarget | null): HTMLElement | null {
  if (!(target instanceof HTMLElement)) return null;
  return target.closest("input, textarea, select, button, [contenteditable='true']");
}

function handleOverlayPointerDown(event: MouseEvent) {
  const preserveTerminal = testTerminalAt(event.target);
  const editable = findEditableTarget(event.target);
  // A NATIVE <select> POPUP IS NOT PART OF THIS DOCUMENT, and both halves of the routine below close
  // it. The list is an OS-level window owned by the BrowserWindow, so `window:focus-current` --
  // `show()` + `focus()` on the owner, arriving over async IPC once the popup is already up -- and the
  // rAF re-focus of the element both dismiss it. It opens and disappears in the same frame, which
  // reads as a dropdown that does not open at all. Chromium focuses the select itself on mousedown,
  // so neither step is wanted here; releasing the terminal's keyboard capture is synchronous DOM and
  // does not touch the popup.
  if (editable instanceof HTMLSelectElement) {
    releaseTerminalKeyboardCapture(preserveTerminal);
    return;
  }
  requestHostWindowFocus();
  releaseTerminalKeyboardCapture(preserveTerminal);
  if (!editable || editable.hasAttribute("disabled")) return;
  requestAnimationFrame(() => {
    requestHostWindowFocus();
    releaseTerminalKeyboardCapture(preserveTerminal);
    if (document.activeElement !== editable) {
      editable.focus({ preventScroll: true });
    }
  });
}

// When a dialog opens, blur the active terminal so xterm.js releases keyboard capture
watch(
  () => layers.value.at(-1)?.id,
  (id) => {
    const overlay = Boolean(id);
    const returning = store.dialogLayers.length < previousStackLength;
    previousStackLength = store.dialogLayers.length;
    if (overlay) {
      releaseTerminalKeyboardCapture();
      requestHostWindowFocus();
      // After the dialog component mounts, focus the first visible input/textarea.
      // Use a rAF retry loop instead of a fixed timeout — works reliably on slow machines
      // where async dialog components take variable time to mount.
      nextTick(() => {
        if (returning || sshStore.authPrompt || sshStore.hostKeyWarning) return;
        let attempts = 0;
        const tryFocus = () => {
          if (layers.value.at(-1)?.id !== id) return;
          const dialog = overlayRef.value?.querySelector(".dialog");
          if (dialog) {
            // A tap or the dialog itself may already have selected a field
            // while this asynchronous autofocus was waiting for a frame.
            if (dialog.contains(document.activeElement)) return;
            // Dialogs whose first input is a rename-in-place (e.g. ProfilesDialog)
            // opt out via data-no-autofocus so opening doesn't look like a rename.
            if ((dialog as HTMLElement).dataset.noAutofocus !== undefined) return;
            const focusable = dialog.querySelector(
              [
                "[autofocus]",
                "input:not([type=hidden]):not(:disabled)",
                "textarea:not(:disabled)",
                "select:not(:disabled)",
                "button:not(:disabled):not([data-no-dialog-autofocus])",
              ].join(", "),
            );
            if (focusable) {
              (focusable as HTMLElement).focus({ preventScroll: true });
              if (document.activeElement === focusable || dialog.contains(document.activeElement)) return;
            }
          }
          overlayRef.value?.focus({ preventScroll: true });
          if (++attempts < 30) requestAnimationFrame(tryFocus);
        };
        requestAnimationFrame(tryFocus);
      });
    }
  },
);

function requestActiveClose(back = false) {
  const topRef = layerRefs.get(layers.value.at(-1)?.id ?? NaN);
  if (topRef?.requestClose) {
    topRef.requestClose();
    return;
  }
  const props = store.overlayProps as Record<string, unknown> | undefined;
  const cb = (
    back ? props?.["onBack"] || props?.["onCancel"] || props?.["onClose"] : props?.["onCancel"] || props?.["onClose"]
  ) as (() => void) | undefined;
  if (cb) cb();
  else if (back) store.backDialog();
  else store.closeDialog();
}

// Esc must close the dialog regardless of where focus is. Vue's `.window`
// modifier is not real, so we attach a window-level listener manually.
function handleEsc(e: KeyboardEvent) {
  if (e.key !== "Escape" || e.defaultPrevented) return;
  if (!store.overlay) return;
  if (store.overlay === "SettingsDialog") return; // the workspace-hosted Settings view runs its own guarded Escape handler
  if (store.overlay === "BusyOverlay") return;
  if (sshStore.authPrompt || sshStore.hostKeyWarning) return;
  const activeLayer = overlayRef.value?.querySelector(".dialog");
  const help = activeLayer?.querySelector('[role="tooltip"][data-open="true"]');
  if (help) return;
  e.preventDefault();
  e.stopPropagation();
  if (store.dialogLayers.length > 1) {
    requestActiveClose(true);
    return;
  }
  requestActiveClose();
}

window.addEventListener("keydown", handleEsc);
onBeforeUnmount(() => window.removeEventListener("keydown", handleEsc));
</script>
