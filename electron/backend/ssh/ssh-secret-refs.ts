import { getLogger } from "../logger.js";

const log = getLogger("ssh");

// A host record can come from a saved panel, so each field may only name its own kind of SSH secret.
const REF_SHAPES = {
  keyRef: /^ssh:key:.+$/u,
  passphraseRef: /^ssh:passphrase:.+$/u,
  passwordRef: /^ssh:password:.+$/u,
} as const;

/** The auth block with every ref of the wrong shape cleared, as if the field were empty. */
export function usableSshAuth<T extends object>(auth: T | undefined): T | undefined {
  if (!auth) return auth;
  const usable = { ...auth } as Record<string, unknown>;
  for (const [field, shape] of Object.entries(REF_SHAPES)) {
    const ref = usable[field];
    if (!ref || (typeof ref === "string" && shape.test(ref))) continue;
    log.warn("ignoring an SSH secret reference of the wrong kind", { field, ref });
    usable[field] = undefined;
  }
  return usable as T;
}
