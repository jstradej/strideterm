import type { IDisposable, Terminal } from "@xterm/xterm";
import { nextTick, onBeforeUnmount, onMounted, ref, watch, type Ref } from "vue";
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
  let attachedTerm: Terminal | undefined;
  const subscriptions: IDisposable[] = [];
  const canJumpToBottom = ref(false);

  function updateJumpState(): void {
    const active = attachedTerm?.buffer.active;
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
      attachedTerm = termStore.attachTerminalPane(id, paneBody)?.term;
      attachedId = id;
      if (attachedTerm) {
        updateJumpState();
        subscriptions.push(
          attachedTerm.onScroll(updateJumpState),
          attachedTerm.onResize(updateJumpState),
          attachedTerm.buffer.onBufferChange(updateJumpState),
        );
      }
    }
  }

  function detach(): void {
    attachRun += 1;
    for (const subscription of subscriptions) subscription.dispose();
    subscriptions.length = 0;
    attachedTerm = undefined;
    canJumpToBottom.value = false;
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
    attachedTerm?.scrollToBottom();
  }

  return { canJumpToBottom, jumpToBottom };
}
