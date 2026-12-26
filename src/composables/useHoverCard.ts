import { nextTick, onBeforeUnmount, ref, type Ref } from "vue";

const HOVER_DELAY_MS = 350;

/**
 * An informational card shown after the pointer (or keyboard focus) rests on an element. The card takes no pointer
 * events, so it closes as soon as the pointer leaves, on a scroll, a click or when the window loses focus.
 */
export function useHoverCard(card: Readonly<Ref<HTMLElement | null | undefined>>, options: { escape?: boolean } = {}) {
  const open = ref(false);
  /** Which anchor the card belongs to, for a list sharing one card. */
  const key = ref("");
  const position = ref({ top: 0, left: 0 });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let anchor: HTMLElement | undefined;
  let pointerX = 0;

  function clearTimer() {
    if (timer) clearTimeout(timer);
    timer = undefined;
  }

  // Below the anchor, starting near the pointer; above it when it would leave the window.
  function place() {
    if (!anchor) return;
    const rect = anchor.getBoundingClientRect();
    const box = card.value?.getBoundingClientRect();
    const width = box?.width || 420;
    const height = box?.height || 0;
    const below = rect.bottom + 6;
    position.value = {
      top: below + height > window.innerHeight - 8 ? Math.max(8, rect.top - height - 6) : below,
      left: Math.min(Math.max(8, pointerX - 32), Math.max(8, window.innerWidth - width - 8)),
    };
  }

  // Only an Escape aimed at the anchor is used up; typed elsewhere it closes the card and travels on.
  function onKeydown(event: KeyboardEvent) {
    if (event.key !== "Escape") return;
    if (anchor?.contains(event.target as Node)) {
      event.preventDefault();
      event.stopPropagation();
    }
    close();
  }

  function show(target: HTMLElement, x: number, nextKey: string) {
    if (open.value && target !== anchor) close();
    clearTimer();
    timer = setTimeout(() => {
      timer = undefined;
      anchor = target;
      pointerX = x;
      key.value = nextKey;
      open.value = true;
      place();
      void nextTick(place);
      window.addEventListener("scroll", close, true);
      window.addEventListener("pointerdown", close, true);
      window.addEventListener("blur", close);
      if (options.escape) window.addEventListener("keydown", onKeydown, true);
    }, HOVER_DELAY_MS);
  }

  function start(event: PointerEvent, nextKey = "") {
    // A touch has no hover to end it.
    if (event.pointerType === "touch") return;
    show(event.currentTarget as HTMLElement, event.clientX, nextKey);
  }

  /** Keyboard focus only: the focus a click or a tap leaves behind opens nothing. */
  function focus(event: FocusEvent, nextKey = "") {
    const target = event.currentTarget as HTMLElement;
    if (target.matches(":focus-visible")) show(target, target.getBoundingClientRect().left + 32, nextKey);
  }

  function close() {
    clearTimer();
    open.value = false;
    window.removeEventListener("scroll", close, true);
    window.removeEventListener("pointerdown", close, true);
    window.removeEventListener("blur", close);
    window.removeEventListener("keydown", onKeydown, true);
  }

  onBeforeUnmount(close);

  return { open, key, position, start, focus, close, place };
}
