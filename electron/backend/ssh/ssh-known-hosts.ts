/// <reference types="node" />
import crypto from "node:crypto";

interface HostLike {
  host: string;
  port?: number;
  hostKeyPolicy?: string;
}

interface KnownHostEntry {
  fingerprint: string;
  keyType: string;
  addedAt: string;
  firstSeenFrom?: string;
}

interface AppState {
  ssh?: {
    hosts?: unknown[];
    keys?: unknown[];
    certificates?: unknown[];
    knownHosts?: Record<string, unknown>;
    settings?: { importedSshConfig?: boolean };
  };
}

export interface Store {
  getState(): AppState;
  mutate(mutator: (state: AppState) => void): Promise<unknown>;
}

export type HostKeyVerdict =
  | { ok: true; first: true; fingerprint: string; keyType: string }
  | { ok: true; fingerprint: string; keyType: string }
  | { ok: false; mismatch: false; fingerprint: string; keyType: string; previous: null }
  | {
      ok: false;
      mismatch: true;
      fingerprint: string;
      keyType: string;
      previous: { fingerprint: string; keyType: string; addedAt: string };
    };

// SHA-256 base64 without padding — matches `ssh-keygen -lf`.
function fingerprintOf(keyBuf: Buffer): string {
  return "SHA256:" + crypto.createHash("sha256").update(keyBuf).digest("base64").replace(/=+$/, "");
}

function hostKey(host: HostLike, known?: Record<string, unknown>): string {
  const port = host.port || 22;
  const legacy = `${host.host}:${port}`;
  if (known && Object.hasOwn(known, legacy)) return legacy;
  return `${host.host.toLowerCase()}:${port}`;
}

/** Host key type saved for the endpoint; empty for a host without a saved key. */
export function savedHostKeyType(store: Store, host: HostLike): string {
  const known = store.getState().ssh?.knownHosts;
  return String((known?.[hostKey(host, known)] as Partial<KnownHostEntry> | undefined)?.keyType || "");
}

/**
 * Inspect a presented host key against the known-hosts store.
 * Returns a structured verdict:
 *   { ok: true }                       — already trusted, proceed
 *   { ok: false, mismatch: true, … }   — known host but fingerprint changed
 *   { ok: false, mismatch: false, … }  — new host (caller decides by policy)
 * Does NOT mutate the store; recording is caller's responsibility after the
 * connection is confirmed.
 */
export function verifyHostKey(
  store: Store,
  host: HostLike,
  { key }: { key: Buffer | { type?: string } },
): HostKeyVerdict {
  const state = store.getState();
  const rawKnown = state.ssh?.knownHosts?.[hostKey(host, state.ssh.knownHosts)];
  const known =
    rawKnown &&
    typeof rawKnown === "object" &&
    typeof (rawKnown as KnownHostEntry).fingerprint === "string" &&
    typeof (rawKnown as KnownHostEntry).keyType === "string" &&
    typeof (rawKnown as KnownHostEntry).addedAt === "string"
      ? (rawKnown as KnownHostEntry)
      : null;
  const keyBuf = Buffer.isBuffer(key) ? key : null;
  const incomingFp = keyBuf ? fingerprintOf(keyBuf) : "";
  const keyType =
    keyBuf && keyBuf.length >= 4 ? inferKeyType(keyBuf) : (!Buffer.isBuffer(key) && key && key.type) || "";

  if (!known) {
    // Brand-new host.
    if (host.hostKeyPolicy === "strict") {
      return { ok: false, mismatch: false, fingerprint: incomingFp, keyType, previous: null };
    }
    // accept-new uses TOFU. warn must be handled by the user's decision dialog
    // before ssh2 proceeds to authentication. Missing policy fails closed like warn.
    if (host.hostKeyPolicy === "accept-new") return { ok: true, first: true, fingerprint: incomingFp, keyType };
    return { ok: false, mismatch: false, fingerprint: incomingFp, keyType, previous: null };
  }

  if (known.fingerprint !== incomingFp) {
    // Strict and accept-new both reject a changed key. Only warn permits a
    // deliberate user decision to replace the saved fingerprint.
    return {
      ok: false,
      mismatch: true,
      fingerprint: incomingFp,
      keyType,
      previous: { fingerprint: known.fingerprint, keyType: known.keyType, addedAt: known.addedAt },
    };
  }

  return { ok: true, fingerprint: incomingFp, keyType };
}

/**
 * Persist (or overwrite) a fingerprint for a host after a successful connect.
 */
export async function recordHostKey(
  store: Store,
  host: HostLike,
  {
    fingerprint,
    keyType,
    previous,
  }: { fingerprint?: string; keyType?: string; previous?: { fingerprint: string } | null },
  mayRecord: () => boolean = () => true,
): Promise<void> {
  if (!fingerprint) return;
  await store.mutate((state) => {
    if (!mayRecord()) return;
    if (!state.ssh) state.ssh = { hosts: [], keys: [], certificates: [], knownHosts: {}, settings: {} };
    if (!state.ssh.knownHosts) state.ssh.knownHosts = {};
    const endpoint = hostKey(host, state.ssh.knownHosts);
    const current = state.ssh.knownHosts[endpoint] as KnownHostEntry | undefined;
    if (current?.fingerprint === fingerprint) return;
    // A parallel connection or import may have established trust while the
    // prompt was visible. Only replace the fingerprint the user reviewed.
    if (current?.fingerprint !== previous?.fingerprint) {
      throw new Error("The saved server key changed. Reconnect and verify the fingerprint again.");
    }
    state.ssh.knownHosts[endpoint] = {
      fingerprint,
      keyType: keyType || "",
      addedAt: new Date().toISOString(),
      firstSeenFrom: previous === undefined ? "tofu" : "user-confirmed",
    };
  });
}

// SSH key blobs start with a length-prefixed algorithm string.
function inferKeyType(buf: Buffer): string {
  try {
    const nameLen = buf.readUInt32BE(0);
    if (nameLen <= 0 || nameLen > 64 || nameLen + 4 > buf.length) return "";
    return buf.slice(4, 4 + nameLen).toString("utf8");
  } catch {
    return "";
  }
}
