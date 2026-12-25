/**
 * Component tests for MobileInputBar — the mobile composer that bypasses the
 * xterm.js Android IME bug (xtermjs/xterm.js#3600) by composing lines in a
 * plain input and submitting it to the PTY through Transport.submitTerminal.
 */
/**
 * Shared set-up for the `MobileInputBar*.test.ts` files: constants, the mount helpers and the suite hooks.
 */
import { beforeEach, vi, type Mock } from "vitest";
import { mount, type VueWrapper } from "@vue/test-utils";
import { setActivePinia, createPinia } from "pinia";
import MobileInputBar from "../../src/components/layout/MobileInputBar.vue";
import { apiKey } from "../../src/types/keys.js";
import { useAppStore } from "../../src/stores/app.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyApi = any;

export const SESSION_ID = "ws-a:panel-shell";
// Workspace credited with the work for a write into SESSION_ID.
export const ORIGIN_WS = "ws-a";
export const COLLAPSED_KEY = "strideterm-mobile-input-collapsed";

export function mountBar({
  isRemote = true,
  sessionId = SESSION_ID as string | null,
  attachTo,
}: { isRemote?: boolean; sessionId?: string | null; attachTo?: Element } = {}): {
  wrapper: VueWrapper;
  writeTerminal: Mock;
  submitTerminal: Mock;
} {
  const store = useAppStore();
  store.activeViewId = sessionId;
  store.activeSessionId = sessionId;
  const writeTerminal = vi.fn();
  const submitTerminal = vi.fn();
  const wrapper = mount(MobileInputBar, {
    attachTo,
    global: {
      provide: { [apiKey]: { isRemote, writeTerminal, submitTerminal } as AnyApi },
    },
  });
  return { wrapper, writeTerminal, submitTerminal };
}

/** Call first inside the suite of every test file of this suite. */
export function registerMobileInputBarSuiteHooks(): void {
  beforeEach(() => {
    setActivePinia(createPinia());
    window.localStorage.removeItem(COLLAPSED_KEY);
    window.localStorage.removeItem("strideterm.mobile.hideKeyboardAfterSend");
    // The bar persists its unsent draft per terminal session in sessionStorage, so a return from the
    // background restores what the user was typing (production hardening §5 "Session" 6). jsdom keeps
    // one storage for the whole file, so without this a draft from one case would be restored into the
    // next one's field — which is exactly what the store must NOT do across browsing contexts.
    window.sessionStorage.clear();
    (window as AnyApi).strideterm = { startupFlags: { windowId: "slot1" } };
    delete (window as AnyApi).StridetermHost;
    delete window.StridetermViewport;
    const store = useAppStore();
    store.payload = {
      appState: {
        activeWorkspaceId: "ws-a",
        workspaces: [],
        profiles: [],
        windowSlots: [],
        settings: {},
      },
      workspace: {
        workspace: { id: "ws-a", panels: [] },
        sessions: [
          { sessionId: SESSION_ID, panelId: "panel-shell", title: "Shell" },
          { sessionId: "ws-a:panel-other", panelId: "panel-other", title: "Other" },
        ],
      },
    } as AnyApi;
  });
}
