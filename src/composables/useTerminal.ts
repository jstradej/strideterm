import type { IDisposable } from "@xterm/xterm";
import { nextTick, onBeforeUnmount, onMounted, ref, watch, type Ref } from "vue";
import type { TerminalView } from "../app/terminal-controller.js";
import { appHandlesWheel } from "../app/terminal-wheel.js";
import { useTerminalStore } from "../stores/terminal.js";

/**
 * Manages terminal attachment lifecycle for a single session.
 *
 * Leaves the terminal view alive in the store on unmount, but detaches its DOM
 * host and observer from the Vue pane so a later mount starts from a clean host.
 *
 * Pass a getter (e.g. `() => props.sessionId`) so the watch fires on prop
 * changes; passing a static string only attaches once at mount.
 */
export function useTerminal(sessionId: string | (() => string), paneBodyRef: Ref<HTMLDivElement | null | undefined>) {
  const termStore = useTerminalStore();
  const getId = typeof sessionId === "function" ? sessionId : () => sessionId;
  let attachRun = 0;
  let attachedId: string | null = null;
  let attachedView: TerminalView | undefined;
  const subscriptions: IDisposable[] = [];
  const canJumpToBottom = ref(false);
  const canScrollApp = ref(false);

  function updateAppScroll(): void {
    canScrollApp.value = !!attachedView && appHandlesWheel(attachedView.term);
  }

  function scrollApp(ticks: number): void {
    attachedView?.scrollApp(ticks);
  }

  function updateJumpState(): void {
    const active = attachedView?.term.buffer.active;
    canJumpToBottom.value = !!active && active.type === "normal" && active.viewportY < active.baseY;
  }

  async function attach(): Promise<void> {
    const run = ++attachRun;
    const id = getId();
    await nextTick();
    if (run !== attachRun) {
      return;
    }
    const paneBody = paneBodyRef.value;
    if (id && paneBody) {
      attachedView = termStore.attachTerminalPane(id, paneBody);
      attachedId = id;
      if (attachedView) {
        const { term } = attachedView;
        updateJumpState();
        updateAppScroll();
        subscriptions.push(
          // Mouse tracking can switch independently of the active buffer.
          term.onWriteParsed(updateAppScroll),
          term.onScroll(updateJumpState),
          term.onResize(updateJumpState),
          term.buffer.onBufferChange(updateJumpState),
        );
      }
    }
  }

  function detach(): void {
    attachRun += 1;
    for (const subscription of subscriptions) subscription.dispose();
    subscriptions.length = 0;
    attachedView = undefined;
    canJumpToBottom.value = false;
    canScrollApp.value = false;
    if (attachedId) {
      termStore.detachTerminalPane(attachedId, paneBodyRef.value);
      attachedId = null;
    }
  }

  onMounted(() => {
    void attach();
  });
  watch(
    getId,
    (nextId, previousId) => {
      if (nextId === previousId) {
        return;
      }
      detach();
      void attach();
    },
    { flush: "post" },
  );
  onBeforeUnmount(detach);

  function jumpToBottom(): void {
    attachedView?.term.scrollToBottom();
  }

  return { canJumpToBottom, jumpToBottom, canScrollApp, scrollApp };
}
