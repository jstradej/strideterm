/// <reference types="node" />
import { randomBytes, createHash } from "node:crypto";
import ssh2 from "ssh2";
import {
  sshHostCreateSchema,
  sshHostUpdateSchema,
  sshHostDeleteSchema,
  sshKeyImportSchema,
  sshKeyGenerateSchema,
  sshKeyDeleteSchema,
  sshKeyRenameSchema,
  sshCertImportSchema,
  sshCertDeleteSchema,
  sshAuthAnswerSchema,
  sshAuthCancelSchema,
  sshAcceptHostKeySchema,
  sshRejectHostKeySchema,
  sshConfigImportSchema,
  sshKnownHostsImportSchema,
} from "../ipc-schemas.js";
import { generateKey } from "./ssh-keygen.js";
import { parseCertificate } from "./ssh-cert.js";
import { runPlatformPreflight, type PlatformCapabilities } from "./ssh-platform.js";
import { knownHostCandidate, readKnownHosts, type KnownHostCandidate } from "./ssh-known-hosts-import.js";

const { utils } = ssh2;

function newId(prefix: string): string {
  return `${prefix}${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
}

interface SshHandlersCtx {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  sshManager: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  store: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  credentialStore: any;
  broadcastState: () => void;
  /** Clock for the capability cache; tests pin it. */
  now?: () => number;
}

/**
 * How long one platform preflight answers every caller.
 *
 * The preflight spawns several processes (wsl, tasklist, ssh-keygen, ssh) and took 2.6–4 s, while
 * the renderer asks for it from several places at startup — every one of them used to pay the full
 * price, and over the relay that blocked the SSH lists behind it. What it reports (installed binaries,
 * a running agent) changes on a human time scale; a minute bounds how stale it can get, and any
 * change to `settings.ssh` (a new ssh path, a new agent path) misses the cache at once.
 */
export const SSH_CAPABILITIES_TTL_MS = 60_000;

export function createSshHandlers({
  sshManager,
  store,
  credentialStore,
  broadcastState,
  now = Date.now,
}: SshHandlersCtx) {
  // Keyed by everything the probe depends on, so a settings change is a miss, not a stale hit.
  let capabilitiesCache: { key: string; at: number; value: PlatformCapabilities } | null = null;
  // Concurrent callers share the probe that is already running instead of spawning their own.
  let capabilitiesProbe: { key: string; promise: Promise<PlatformCapabilities> } | null = null;

  /**
   * `refresh` is the user asking (Settings → SSH): someone who just installed OpenSSH or started an
   * agent must not be shown the minute-old answer. It skips the cached value, never a probe that is
   * already running — that one started after the cached value and answers for both.
   */
  async function platformCapabilities(refresh: boolean): Promise<PlatformCapabilities> {
    const settings = store.getState().settings?.ssh || {};
    const safeStorageAvailable = credentialStore.isEncryptionAvailable?.() !== false;
    const key = JSON.stringify({ settings, safeStorageAvailable });
    if (!refresh && capabilitiesCache?.key === key && now() - capabilitiesCache.at < SSH_CAPABILITIES_TTL_MS) {
      return capabilitiesCache.value;
    }
    if (capabilitiesProbe?.key === key) return capabilitiesProbe.promise;
    const probe = {
      key,
      promise: runPlatformPreflight({
        safeStorageAvailable,
        systemSshPath: settings.systemSshPath || "",
        wslSshExec: settings.wslSshExec || "ssh",
        agentPath: settings.agentPath || "",
      }).then((result) => result.capabilities),
    };
    capabilitiesProbe = probe;
    try {
      const value = await probe.promise;
      if (capabilitiesProbe === probe) capabilitiesCache = { key, at: now(), value };
      return value;
    } finally {
      if (capabilitiesProbe === probe) capabilitiesProbe = null;
    }
  }
  function countReferences(keyId: string) {
    const state = store.getState();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const hosts = (state.ssh?.hosts || []).filter((h: any) => h.auth?.keyRef === keyId);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const certs = (state.ssh?.certificates || []).filter((c: any) => c.keyId === keyId);
    return { hosts, certs };
  }

  return {
    async "ssh:capabilities:get"(payload?: unknown) {
      return platformCapabilities((payload as { refresh?: unknown } | undefined)?.refresh === true);
    },
    async "ssh:hosts:list"() {
      return sshManager.listHosts();
    },

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async "ssh:hosts:create"(payload: any) {
      const parsed = sshHostCreateSchema.parse(payload);
      const host = await sshManager.createHost(parsed);
      broadcastState();
      return host;
    },

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async "ssh:hosts:update"(payload: any) {
      const parsed = sshHostUpdateSchema.parse(payload);
      const host = await sshManager.updateHost(parsed.id, parsed.patch);
      broadcastState();
      return host;
    },

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async "ssh:hosts:delete"(payload: any) {
      const parsed = sshHostDeleteSchema.parse(payload);
      const result = await sshManager.deleteHost(parsed.id);
      if (!result.ok) return result;
      broadcastState();
      return result;
    },

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async "ssh:hosts:duplicate"(payload: any) {
      const { id } = sshHostDeleteSchema.parse(payload);
      const host = sshManager.getHost(id);
      if (!host) throw new Error("Host not found");
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const copy: any = { ...host, name: `${host.name} (copy)` };
      delete copy.id;
      delete copy.createdAt;
      delete copy.updatedAt;
      delete copy.lastConnectedAt;
      const newHost = await sshManager.createHost(copy);
      broadcastState();
      return newHost;
    },

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async "ssh:hosts:test"(payload: any) {
      const { id } = sshHostDeleteSchema.parse(payload);
      const host = sshManager.getHost(id);
      if (!host) throw new Error("Host not found");
      const settings = store.getState().settings?.ssh || {};
      const { resolveSshLaunchVia } = await import("../../shared/ssh-connection.js");
      const { APP_CONFIG } = await import("../../../config/app-config.js");
      const mode = resolveSshLaunchVia(
        host.advanced?.launchVia,
        settings.defaultLaunchVia,
        APP_CONFIG.ssh.defaultLaunchVia,
      );
      if (mode !== "ssh2") {
        return {
          ok: false,
          error: "unsupported",
          message: "Setup check does not test System SSH or WSL. Use Connect to verify this client.",
        };
      }

      const sessionId = `ssh-test-${Date.now()}-${randomBytes(3).toString("hex")}`;
      try {
        await sshManager.createSession({
          sessionId,
          inlineHost: { ...host, advanced: { ...host.advanced, launchVia: "ssh2", command: undefined } },
          cols: 80,
          rows: 24,
          onData: () => {},
          onExit: () => {},
        });
      } catch (err) {
        return { ok: false, error: (err as Error).message };
      }

      try {
        await sshManager.stop(sessionId);
      } catch {
        // best effort cleanup
      }
      return { ok: true, message: "Connected and disconnected cleanly" };
    },

    async "ssh:keys:list"() {
      return store.getState().ssh?.keys || [];
    },

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async "ssh:keys:import"(payload: any) {
      const parsed = sshKeyImportSchema.parse(payload);
      const key = utils.parseKey(parsed.privateKey, parsed.passphrase);
      if (key instanceof Error || !key.isPrivateKey()) {
        throw new Error(
          key instanceof Error
            ? `Invalid private key or passphrase: ${key.message}`
            : "The selected key must contain a private key.",
        );
      }
      const publicSsh = key.getPublicSSH();
      const fingerprint = `SHA256:${createHash("sha256").update(publicSsh).digest("base64").replace(/=+$/, "")}`;
      const publicKey = `${key.type} ${publicSsh.toString("base64")}${key.comment ? ` ${key.comment}` : ""}`;
      const id = newId("ssh:key:");
      const keyMeta = {
        id,
        label: parsed.label || "Imported key",
        kind: key.type,
        publicKey,
        fingerprint,
        hasPassphrase: Boolean(parsed.passphrase),
        createdAt: new Date().toISOString(),
      };

      const requireEncryptedStorage = store.getState().settings?.ssh?.requireEncryptedStorage;
      try {
        await credentialStore.setSecret(id, parsed.privateKey, { requireEncryptedStorage });
        if (parsed.passphrase) {
          await credentialStore.setSecret(`ssh:passphrase:${id}`, parsed.passphrase, { requireEncryptedStorage });
        }
      } catch (err) {
        await credentialStore.deleteSecret(id).catch(() => {});
        await credentialStore.deleteSecret(`ssh:passphrase:${id}`).catch(() => {});
        throw err;
      }

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await store.mutate((state: any) => {
        if (!state.ssh) state.ssh = { hosts: [], keys: [], certificates: [], knownHosts: {}, settings: {} };
        if (!Array.isArray(state.ssh.keys)) state.ssh.keys = [];
        state.ssh.keys.push(keyMeta);
      });
      broadcastState();
      return keyMeta;
    },

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async "ssh:keys:generate"(payload: any) {
      const parsed = sshKeyGenerateSchema.parse(payload);
      const { privateKey, publicKey, source } = await generateKey({
        kind: parsed.kind,
        comment: parsed.comment || "",
        passphrase: parsed.passphrase || "",
      });

      const id = newId("ssh:key:");
      const keyMeta = {
        id,
        label: parsed.comment || `${parsed.kind} key`,
        kind: parsed.kind,
        publicKey: publicKey.trim(),
        hasPassphrase: Boolean(parsed.passphrase),
        source,
        createdAt: new Date().toISOString(),
      };

      const requireEncryptedStorage = store.getState().settings?.ssh?.requireEncryptedStorage;
      await credentialStore.setSecret(id, privateKey, { requireEncryptedStorage });
      if (parsed.passphrase) {
        await credentialStore.setSecret(`ssh:passphrase:${id}`, parsed.passphrase, { requireEncryptedStorage });
      }

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await store.mutate((state: any) => {
        if (!state.ssh) state.ssh = { hosts: [], keys: [], certificates: [], knownHosts: {}, settings: {} };
        if (!Array.isArray(state.ssh.keys)) state.ssh.keys = [];
        state.ssh.keys.push(keyMeta);
      });
      broadcastState();
      return keyMeta;
    },

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async "ssh:keys:delete"(payload: any) {
      const { id } = sshKeyDeleteSchema.parse(payload);
      const { hosts, certs } = countReferences(id);
      if (hosts.length > 0 || certs.length > 0) {
        return {
          ok: false,
          error: "in-use",
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          hosts: hosts.map((h: any) => ({ id: h.id, name: h.name })),
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          certs: certs.map((c: any) => ({ id: c.id, keyIdString: c.keyIdString || c.id })),
        };
      }

      await credentialStore.deleteSecret(id);
      await credentialStore.deleteSecret(`ssh:passphrase:${id}`);

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await store.mutate((state: any) => {
        if (!state.ssh) return;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        state.ssh.keys = (state.ssh.keys || []).filter((k: any) => k.id !== id);
      });
      broadcastState();
      return { ok: true };
    },

    async "ssh:keys:rename"(payload: unknown) {
      const parsed = sshKeyRenameSchema.parse(payload);
      return sshManager.renameKey(parsed);
    },

    async "ssh:certs:list"() {
      return store.getState().ssh?.certificates || [];
    },

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async "ssh:certs:import"(payload: any) {
      const parsed = sshCertImportSchema.parse(payload);
      const decoded = parseCertificate(parsed.certificate);
      const id = newId("ssh:cert:");
      const cert = {
        id,
        keyId: parsed.keyId || "",
        publicCert: parsed.certificate.trim(),
        createdAt: new Date().toISOString(),
        ...decoded,
      };
      await credentialStore.setSecret(id, parsed.certificate);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await store.mutate((state: any) => {
        if (!state.ssh) state.ssh = { hosts: [], keys: [], certificates: [], knownHosts: {}, settings: {} };
        if (!Array.isArray(state.ssh.certificates)) state.ssh.certificates = [];
        state.ssh.certificates.push(cert);
      });
      broadcastState();
      return cert;
    },

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async "ssh:certs:delete"(payload: any) {
      const { id } = sshCertDeleteSchema.parse(payload);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const hosts = (store.getState().ssh?.hosts || []).filter((h: any) => h.auth?.certRef === id);
      if (hosts.length) {
        return {
          ok: false,
          error: "in-use",
          hosts: hosts.map((h: { id: string; name?: string }) => ({ id: h.id, name: h.name || h.id })),
        };
      }
      await credentialStore.deleteSecret(id);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await store.mutate((state: any) => {
        if (!state.ssh) return;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: store mutate draft unknown sub-schema
        state.ssh.certificates = (state.ssh.certificates || []).filter((c: any) => c.id !== id);
      });
      broadcastState();
      return { ok: true };
    },

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async "ssh:auth:answer"(payload: any) {
      const parsed = sshAuthAnswerSchema.parse(payload);
      sshManager.answerAuthPrompt(parsed.sessionId, parsed.answers, parsed.promptId);
      return { ok: true };
    },

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async "ssh:auth:cancel"(payload: any) {
      const parsed = sshAuthCancelSchema.parse(payload);
      sshManager.cancelAuthPrompt(parsed.sessionId, parsed.promptId);
      return { ok: true };
    },

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async "ssh:host-key:accept"(payload: any) {
      const parsed = sshAcceptHostKeySchema.parse(payload);
      await sshManager.acceptHostKey(parsed.sessionId, parsed.mode, parsed.promptId);
      return { ok: true };
    },

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async "ssh:host-key:reject"(payload: any) {
      const parsed = sshRejectHostKeySchema.parse(payload);
      sshManager.rejectHostKey(parsed.sessionId, parsed.promptId);
      return { ok: true };
    },

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async "ssh:config:preview"(payload: any) {
      const { parseSshConfig } = await import("./ssh-config-parser.js");
      const parsed = sshConfigImportSchema.parse(payload || {});
      return parseSshConfig(parsed.path);
    },

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async "ssh:config:import"(payload: any) {
      const { parseSshConfig } = await import("./ssh-config-parser.js");
      const parsed = sshConfigImportSchema.parse(payload || {});
      const hosts = await parseSshConfig(parsed.path);
      const selected =
        parsed.hostIds && parsed.hostIds.length > 0 ? hosts.filter((h) => parsed.hostIds!.includes(h.name)) : hosts;

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const created: any[] = [];
      for (const h of selected) {
        created.push(await sshManager.createHost({ ...h, auth: { methods: ["publickey"], agent: "auto" } }));
      }
      broadcastState();
      return created;
    },

    async "ssh:known-hosts:import"(payload: unknown) {
      const parsed = sshKnownHostsImportSchema.parse(payload || {});
      const source = await readKnownHosts(parsed.path);
      const state = store.getState();
      const known = state.ssh?.knownHosts || {};
      const entries: KnownHostCandidate[] = [];
      let conflicts = 0;
      let alreadyTrusted = 0;
      const byEndpoint = new Map<string, (typeof source.entries)[number][]>();
      for (const entry of source.entries) {
        const key = `${entry.host}:${entry.port}`;
        const group = byEndpoint.get(key);
        if (group) group.push(entry);
        else byEndpoint.set(key, [entry]);
      }
      for (const [key, grouped] of byEndpoint) {
        const entry = knownHostCandidate(grouped);
        if (!entry) {
          conflicts += grouped.length;
          continue;
        }
        const existing = known[key];
        if (!existing) entries.push(entry);
        else if (typeof existing === "object" && grouped.some((line) => line.fingerprint === existing.fingerprint))
          alreadyTrusted++;
        else conflicts++;
      }
      // Bind confirmation to both the exact source bytes and the exact set of new keys
      // shown in preview, so a file or trust-store change requires another review.
      const reviewDigest = createHash("sha256")
        .update(
          JSON.stringify([
            source.digest,
            entries.flatMap((entry) =>
              (entry.options || [entry]).map((key) => [key.host, key.port, key.fingerprint, key.keyType, key.line]),
            ),
          ]),
        )
        .digest("hex");
      if (parsed.action === "confirm" && (!parsed.digest || parsed.digest !== reviewDigest)) {
        throw new Error(
          "The known_hosts file or trust store changed after preview. Preview it again before importing.",
        );
      }
      if (parsed.action === "preview") {
        return { path: source.path, digest: reviewDigest, entries, skipped: source.skipped, conflicts, alreadyTrusted };
      }
      const chosen = new Map((parsed.choices || []).map((item) => [`${item.host}:${item.port}`, item.fingerprint]));
      const selected = entries.map((entry) => {
        const fingerprint = chosen.get(`${entry.host}:${entry.port}`);
        if (!fingerprint) return entry;
        // Only a key the preview offered for this very address.
        const option = (entry.options || [entry]).find((item) => item.fingerprint === fingerprint);
        if (!option) throw new Error(`The chosen key is not in the preview for ${entry.host}. Preview it again.`);
        return option;
      });
      let imported = 0;
      let concurrentConflicts = 0;
      await store.mutate((current: typeof state) => {
        if (!current.ssh) current.ssh = { hosts: [], keys: [], certificates: [], knownHosts: {}, settings: {} };
        if (!current.ssh.knownHosts) current.ssh.knownHosts = {};
        for (const entry of selected) {
          const key = `${entry.host}:${entry.port}`;
          const existing = current.ssh.knownHosts[key];
          if (existing) {
            if (typeof existing === "object" && existing.fingerprint !== entry.fingerprint) concurrentConflicts++;
            continue;
          }
          current.ssh.knownHosts[key] = {
            fingerprint: entry.fingerprint,
            keyType: entry.keyType,
            addedAt: new Date().toISOString(),
            firstSeenFrom: "openssh-known-hosts",
          };
          imported++;
        }
      });
      if (imported > 0) broadcastState();
      return {
        path: source.path,
        digest: reviewDigest,
        imported,
        skipped: source.skipped,
        conflicts: conflicts + concurrentConflicts,
        alreadyTrusted,
      };
    },
  };
}

function inferKeyKind(pem: string): string {
  if (!pem) return "unknown";
  const head = pem.slice(0, 512);
  if (/BEGIN OPENSSH PRIVATE KEY/.test(head)) return "openssh";
  if (/BEGIN RSA PRIVATE KEY/.test(head)) return "rsa";
  if (/BEGIN EC PRIVATE KEY/.test(head)) return "ecdsa";
  if (/BEGIN (ENCRYPTED )?PRIVATE KEY/.test(head)) return "pkcs8";
  return "unknown";
}
