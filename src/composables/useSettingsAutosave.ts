import {
  computed,
  inject,
  onScopeDispose,
  provide,
  ref,
  shallowReactive,
  watch,
  type InjectionKey,
  type Ref,
} from "vue";
import { useNotificationStore } from "../stores/notifications.js";
import { userFacingMessage } from "../lib/error-message.js";

type SaveStatus = "idle" | "pending" | "saving" | "saved" | "invalid" | "error";
interface SettingsSave {
  status: Ref<SaveStatus>;
  error: Ref<string>;
  flush(): Promise<boolean>;
}

const registerKey: InjectionKey<(save: SettingsSave) => () => void> = Symbol("settings autosave");

export function changedSettingsFields<T extends object>(next: T, previous: T): Partial<T> {
  const patch: Partial<T> = {};
  for (const key of Object.keys(next) as (keyof T)[]) {
    if (JSON.stringify(next[key]) !== JSON.stringify(previous[key])) patch[key] = next[key];
  }
  return patch;
}

export function provideSettingsAutosave() {
  const editors = shallowReactive(new Set<SettingsSave>());
  function register(save: SettingsSave) {
    editors.add(save);
    return () => {
      editors.delete(save);
    };
  }
  provide(registerKey, register);
  const status = computed<SaveStatus>(() => {
    const states = Array.from(editors, (save) => save.status.value);
    return (
      (["invalid", "error", "saving", "pending", "saved"] as const).find((state) => states.includes(state)) ?? "idle"
    );
  });
  const error = computed(
    () => Array.from(editors).find((save) => save.status.value === status.value)?.error.value ?? "",
  );
  async function flush() {
    // Another editor can change while a slower write is still being acknowledged.
    do {
      const results = await Promise.all(Array.from(editors, (save) => save.flush()));
      if (!results.every(Boolean)) return false;
    } while (Array.from(editors).some((save) => save.status.value === "pending" || save.status.value === "saving"));
    return true;
  }
  return { register, status, error, flush };
}

/** One acknowledged snapshot and at most one outstanding write per editor. The next write always
 * compares the latest input with what was actually acknowledged, including edits made during IPC. */
export function useSettingsAutosave<T extends object>(
  read: () => T,
  persist: (next: T, previous: T) => Promise<void>,
  options: { validate?: (next: T) => string | undefined } = {},
) {
  const serialize = () => JSON.stringify(read());
  let acknowledged = serialize();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let adopting = false;
  let writing: Promise<boolean> | undefined;
  const status = ref<SaveStatus>("idle");
  const error = ref("");

  function cancelTimer() {
    clearTimeout(timer);
    timer = undefined;
  }
  function dismissSaved() {
    if (status.value === "saved") status.value = "idle";
  }
  watch(status, (state, _, onCleanup) => {
    if (state !== "saved") return;
    const timeout = setTimeout(dismissSaved, 3000);
    onCleanup(() => clearTimeout(timeout));
  });
  async function write(candidate: string): Promise<boolean> {
    const next = JSON.parse(candidate) as T;
    const invalid = options.validate?.(next);
    if (invalid) {
      error.value = invalid;
      status.value = "invalid";
      return false;
    }
    status.value = "saving";
    error.value = "";
    try {
      await persist(next, JSON.parse(acknowledged) as T);
      acknowledged = candidate;
      return true;
    } catch (reason) {
      // The failed request may already have been superseded by a new edit, or by
      // the user restoring the acknowledged value. Let flush check the latest draft.
      if (serialize() !== candidate) return true;
      error.value = userFacingMessage(reason, "Changes could not be saved.");
      status.value = "error";
      return false;
    }
  }
  async function flush(): Promise<boolean> {
    cancelTimer();
    while (writing || serialize() !== acknowledged) {
      writing ??= write(serialize()).finally(() => {
        writing = undefined;
      });
      if (!(await writing)) return false;
    }
    error.value = "";
    if (status.value !== "idle") status.value = "saved";
    return true;
  }
  watch(
    serialize,
    () => {
      if (adopting || writing) return;
      cancelTimer();
      error.value = "";
      if (serialize() === acknowledged) {
        status.value = "idle";
        return;
      }
      status.value = "pending";
      timer = setTimeout(() => {
        void flush();
      }, 400);
    },
    { flush: "sync" },
  );

  /** Refresh a pristine form from a host broadcast without writing the same values back. */
  function adopt(update: () => void) {
    if (writing || serialize() !== acknowledged) return;
    adopting = true;
    try {
      update();
      acknowledged = serialize();
    } finally {
      adopting = false;
    }
  }
  const register = inject(registerKey, undefined);
  const save = { status, error, flush, adopt, dismissSaved, grouped: Boolean(register) };
  const unregister = register?.(save);
  onScopeDispose(() => {
    cancelTimer();
    unregister?.();
    // Programmatic navigation can replace Settings without using its Back button.
    if (status.value === "pending" || status.value === "saving") {
      void flush().then((ok) => {
        if (!ok) useNotificationStore().showError("Changes could not be saved", error.value);
      });
    }
  });
  return save;
}
