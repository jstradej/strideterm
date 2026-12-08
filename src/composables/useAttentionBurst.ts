import { onScopeDispose, readonly, ref, watch, type WatchSource } from "vue";

// A permanent pulse keeps the renderer and GPU drawing frames for as long as anything is unread.
// What matters is the moment the user comes back, so pulse for a bounded burst there instead.
export const ATTENTION_BURST_MS = 8000;

export function useAttentionBurst(count: WatchSource<number>) {
  const bursting = ref(false);
  let timer: ReturnType<typeof setTimeout> | null = null;
  let listeners: AbortController | null = null;

  function startBurst() {
    if (bursting.value) return;
    bursting.value = true;
    timer = setTimeout(() => {
      timer = null;
      bursting.value = false;
    }, ATTENTION_BURST_MS);
  }

  function stopBurst() {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    bursting.value = false;
  }

  function onInteract() {
    if (!bursting.value) {
      startBurst();
      return;
    }
    setPending(false);
  }

  function setPending(value: boolean) {
    if (!value) {
      listeners?.abort();
      listeners = null;
      return;
    }
    if (listeners) return;
    listeners = new AbortController();
    const { signal } = listeners;
    window.addEventListener("focus", startBurst, { passive: true, signal });
    document.documentElement.addEventListener("pointerenter", startBurst, { passive: true, signal });
    for (const type of ["pointermove", "pointerdown", "keydown"] as const) {
      window.addEventListener(type, onInteract, { passive: true, signal });
    }
  }

  watch(
    count,
    (next, previous = 0) => {
      if (next <= 0) {
        stopBurst();
        setPending(false);
        return;
      }
      if (next <= previous) return;
      setPending(true);
      if (document.hasFocus()) startBurst();
    },
    { immediate: true },
  );

  onScopeDispose(() => {
    stopBurst();
    setPending(false);
  });

  return { bursting: readonly(bursting) };
}
