// Monaco takes its input through its own elements, not always a plain textarea.
const TEXT_ENTRY = "input, textarea, select, [contenteditable]:not([contenteditable='false']), .monaco-editor";

/**
 * Whether a key event is the user typing text, which a single-key shortcut must leave alone. Every keydown
 * handler with a plain-letter shortcut checks it first: a note or field can sit inside the handler's element
 * (teleported content bubbles there too), so `text-entry-source-guard.test.ts` enforces the check.
 */
export function isTextEntryTarget(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(TEXT_ENTRY) !== null;
}
