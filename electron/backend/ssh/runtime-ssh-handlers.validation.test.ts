import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, test, vi } from "vitest";
import ssh2 from "ssh2";
import { createSshHandlers } from "./runtime-ssh-handlers.js";

const { utils } = ssh2;

const privateKey = generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({
    type: "pkcs1",
    format: "pem",
  })
  .toString();

function fixture() {
  const state = {
    settings: { ssh: { defaultLaunchVia: "system-ssh", requireEncryptedStorage: true } },
    ssh: {
      hosts: [] as {
        id: string;
        name: string;
        auth: { keyRef?: string; certRef?: string };
        advanced?: { launchVia: string; command?: string };
      }[],
      keys: [] as { id: string; publicKey?: string; fingerprint?: string }[],
      certificates: [] as { id: string; keyId: string }[],
      knownHosts: {} as Record<string, { fingerprint: string; keyType: string; addedAt: string }>,
    },
  };
  const credentialStore = {
    setSecret: vi.fn(async () => {}),
    deleteSecret: vi.fn(async () => {}),
    isEncryptionAvailable: () => true,
  };
  const sshManager = {
    getHost: vi.fn((id: string) => state.ssh.hosts.find((host) => host.id === id)),
    createSession: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
  };
  const handlers = createSshHandlers({
    store: { getState: () => state, mutate: async (change: (_state: typeof state) => void) => change(state) },
    credentialStore,
    sshManager,
    broadcastState: vi.fn(),
  });
  return { state, credentialStore, sshManager, handlers };
}

describe("SSH management boundaries", () => {
  test("explains unreadable import paths and rejects folders without modifying trust", async () => {
    const { handlers, state } = fixture();
    const dir = await mkdtemp(path.join(os.tmpdir(), "strideterm-known-hosts-"));
    try {
      const preview = (file: string) => handlers["ssh:known-hosts:import"]({ path: file, action: "preview" });
      await expect(preview(path.join(dir, "missing"))).rejects.toThrow("Check the path");
      await expect(preview(dir)).rejects.toThrow("Folders and symbolic links");
      expect(state.ssh.knownHosts).toEqual({});
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  test("previews only new known_hosts keys, then imports the exact reviewed set without replacing trust", async () => {
    const { handlers, state } = fixture();
    const dir = await mkdtemp(path.join(os.tmpdir(), "strideterm-known-hosts-"));
    const file = path.join(dir, "known_hosts");
    try {
      const parsed = utils.parseKey(privateKey);
      if (parsed instanceof Error || Array.isArray(parsed)) throw new Error("Invalid test key");
      const publicKey = parsed.getPublicSSH().toString("base64");
      const keyType = parsed.type;
      const fingerprint = `SHA256:${createHash("sha256").update(parsed.getPublicSSH()).digest("base64").replace(/=+$/, "")}`;
      state.ssh.knownHosts["same.example:22"] = { fingerprint, keyType, addedAt: "now" };
      state.ssh.knownHosts["conflict.example:22"] = { fingerprint: "different", keyType, addedAt: "now" };
      await writeFile(
        file,
        `same.example ${keyType} ${publicKey}\nnew.example ${keyType} ${publicKey}\nconflict.example ${keyType} ${publicKey}\n`,
      );

      const preview = (await handlers["ssh:known-hosts:import"]({ path: file, action: "preview" })) as {
        digest: string;
        entries: { host: string }[];
        conflicts: number;
        alreadyTrusted: number;
        skipped: number;
      };
      expect(preview.entries.map((entry) => entry.host)).toEqual(["new.example"]);
      expect(preview).toMatchObject({ conflicts: 1, alreadyTrusted: 1, skipped: 0 });
      await expect(
        handlers["ssh:known-hosts:import"]({ path: file, action: "confirm", digest: preview.digest }),
      ).resolves.toMatchObject({ imported: 1 });
      expect(state.ssh.knownHosts["new.example:22"]).toMatchObject({
        fingerprint,
        keyType,
        firstSeenFrom: "openssh-known-hosts",
      });
      expect(state.ssh.knownHosts["conflict.example:22"].fingerprint).toBe("different");
      expect(await readFile(file, "utf8")).toContain("new.example");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a server listed with several key types offers each one and saves only the chosen key", async () => {
    const { handlers, state } = fixture();
    const dir = await mkdtemp(path.join(os.tmpdir(), "strideterm-known-hosts-"));
    const file = path.join(dir, "known_hosts");
    const makeKey = (type: "ed25519" | "ecdsa") => {
      const parsed = utils.parseKey(
        type === "ecdsa"
          ? utils.generateKeyPairSync("ecdsa", { bits: 256 }).private
          : utils.generateKeyPairSync("ed25519").private,
      );
      if (parsed instanceof Error || Array.isArray(parsed)) throw new Error("Invalid test key");
      const blob = parsed.getPublicSSH();
      return {
        text: `${parsed.type} ${blob.toString("base64")}`,
        fingerprint: `SHA256:${createHash("sha256").update(blob).digest("base64").replace(/=+$/, "")}`,
      };
    };
    const [ecdsa, ed25519, otherEd25519] = [makeKey("ecdsa"), makeKey("ed25519"), makeKey("ed25519")];
    const run = (payload: object) =>
      handlers["ssh:known-hosts:import"]({ path: file, ...payload }) as Promise<{
        digest: string;
        entries: { host: string; fingerprint: string; options?: { fingerprint: string }[] }[];
      }>;
    try {
      state.ssh.knownHosts["saved.example:22"] = {
        fingerprint: ecdsa.fingerprint,
        keyType: "ecdsa-sha2-nistp256",
        addedAt: "now",
      };
      await writeFile(
        file,
        [
          ...["suggested.example", "chosen.example", "saved.example"].flatMap((host) => [
            `${host} ${ecdsa.text}`,
            `${host} ${ed25519.text}`,
          ]),
          // Nothing says which of the two is current, so the third key is not taken either.
          `unclear.example ${ed25519.text}`,
          `unclear.example ${otherEd25519.text}`,
          `unclear.example ${ecdsa.text}`,
        ].join("\n"),
      );
      const preview = await run({ action: "preview" });
      expect(preview).toMatchObject({ conflicts: 3, alreadyTrusted: 1 });
      expect(preview.entries.map((entry) => [entry.host, entry.fingerprint])).toEqual([
        ["suggested.example", ed25519.fingerprint],
        ["chosen.example", ed25519.fingerprint],
      ]);
      expect(preview.entries[1].options?.map((option) => option.fingerprint)).toEqual([
        ed25519.fingerprint,
        ecdsa.fingerprint,
      ]);

      const confirm = (fingerprint: string) =>
        run({
          action: "confirm",
          digest: preview.digest,
          choices: [{ host: "chosen.example", port: 22, fingerprint }],
        });
      await expect(confirm(otherEd25519.fingerprint)).rejects.toThrow("not in the preview");
      expect(Object.keys(state.ssh.knownHosts)).toEqual(["saved.example:22"]);
      await expect(confirm(ecdsa.fingerprint)).resolves.toMatchObject({ imported: 2 });
      expect(state.ssh.knownHosts["suggested.example:22"].fingerprint).toBe(ed25519.fingerprint);
      expect(state.ssh.knownHosts["chosen.example:22"]).toMatchObject({
        fingerprint: ecdsa.fingerprint,
        keyType: "ecdsa-sha2-nistp256",
      });
      expect(state.ssh.knownHosts["unclear.example:22"]).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("known_hosts confirmation rejects a changed file and changed preview trust set", async () => {
    const { handlers, state } = fixture();
    const dir = await mkdtemp(path.join(os.tmpdir(), "strideterm-known-hosts-"));
    const file = path.join(dir, "known_hosts");
    try {
      const parsed = utils.parseKey(privateKey);
      if (parsed instanceof Error || Array.isArray(parsed)) throw new Error("Invalid test key");
      const publicKey = parsed.getPublicSSH().toString("base64");
      await writeFile(file, `new.example ${parsed.type} ${publicKey}\n`);
      const preview = (await handlers["ssh:known-hosts:import"]({ path: file, action: "preview" })) as {
        digest: string;
      };
      await writeFile(file, `other.example ${parsed.type} ${publicKey}\n`);
      await expect(
        handlers["ssh:known-hosts:import"]({ path: file, action: "confirm", digest: preview.digest }),
      ).rejects.toThrow("changed after preview");

      const second = (await handlers["ssh:known-hosts:import"]({ path: file, action: "preview" })) as {
        digest: string;
      };
      state.ssh.knownHosts["other.example:22"] = { fingerprint: "new trust", keyType: parsed.type, addedAt: "now" };
      await expect(
        handlers["ssh:known-hosts:import"]({ path: file, action: "confirm", digest: second.digest }),
      ).rejects.toThrow("changed after preview");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("rejects invalid private-key material before persisting any secret or metadata", async () => {
    const { handlers, credentialStore, state } = fixture();
    await expect(handlers["ssh:keys:import"]({ privateKey: "not a private key", label: "invalid" })).rejects.toThrow();
    expect(credentialStore.setSecret).not.toHaveBeenCalled();
    expect(state.ssh.keys).toEqual([]);
  });

  test("records a public key and fingerprint derived from the actual imported key", async () => {
    const { handlers } = fixture();
    const imported = await handlers["ssh:keys:import"]({ privateKey, label: "valid" });
    const parsed = utils.parseKey(privateKey);
    if (parsed instanceof Error || Array.isArray(parsed)) throw new Error("Invalid test key");
    const publicBytes = parsed.getPublicSSH();
    const expectedFingerprint = `SHA256:${createHash("sha256").update(publicBytes).digest("base64").replace(/=+$/, "")}`;
    expect(imported).toMatchObject({ fingerprint: expectedFingerprint });
    const publicKey = utils.parseKey((imported as { publicKey?: string }).publicKey || "");
    if (publicKey instanceof Error || Array.isArray(publicKey))
      throw new Error("Imported public key is missing or invalid");
    expect(publicKey.getPublicSSH()).toEqual(publicBytes);
  });

  test("rejects an incorrect encrypted-key passphrase before writing secrets", async () => {
    const sshpk = await import("sshpk");
    const encrypted = sshpk.parsePrivateKey(privateKey).toString("ssh-private", { passphrase: "correct" });
    const { handlers, credentialStore } = fixture();
    await expect(
      handlers["ssh:keys:import"]({ privateKey: encrypted, passphrase: "incorrect", label: "encrypted" }),
    ).rejects.toThrow();
    expect(credentialStore.setSecret).not.toHaveBeenCalled();
  });

  test("applies the current encrypted-storage setting to every private-key and passphrase write", async () => {
    const { handlers, credentialStore, state } = fixture();
    state.settings.ssh.requireEncryptedStorage = false;
    await handlers["ssh:keys:import"]({ privateKey, passphrase: "stored-passphrase", label: "policy" });
    expect(credentialStore.setSecret).toHaveBeenCalledTimes(2);
    for (const call of credentialStore.setSecret.mock.calls) expect(call).toHaveLength(3);
    expect(credentialStore.setSecret).toHaveBeenNthCalledWith(1, expect.any(String), privateKey, {
      requireEncryptedStorage: false,
    });
    expect(credentialStore.setSecret).toHaveBeenNthCalledWith(2, expect.any(String), "stored-passphrase", {
      requireEncryptedStorage: false,
    });
  });

  test("refuses key deletion with host or certificate dependencies even when cascade is requested", async () => {
    const { handlers, credentialStore, state } = fixture();
    state.ssh.hosts.push({ id: "host", name: "production", auth: { keyRef: "key" } });
    state.ssh.certificates.push({ id: "cert", keyId: "key" });
    const result = await handlers["ssh:keys:delete"]({ id: "key", cascade: true });
    expect(result).toMatchObject({ ok: false, error: "in-use", hosts: [{ id: "host" }], certs: [{ id: "cert" }] });
    expect(credentialStore.deleteSecret).not.toHaveBeenCalled();
    expect(state.ssh.hosts[0].auth.keyRef).toBe("key");
  });

  test("a failed passphrase write rolls back the private key without adding metadata", async () => {
    const { handlers, credentialStore, state } = fixture();
    credentialStore.setSecret.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("Keychain unavailable"));
    await expect(handlers["ssh:keys:import"]({ privateKey, passphrase: "secret", label: "rollback" })).rejects.toThrow(
      "Keychain unavailable",
    );
    expect(state.ssh.keys).toEqual([]);
    expect(credentialStore.deleteSecret).toHaveBeenCalledTimes(2);
  });

  test("does not substitute Built-in SSH for a host inheriting system SSH during a connection test", async () => {
    const { handlers, sshManager, state } = fixture();
    state.ssh.hosts.push({
      id: "host",
      name: "system",
      auth: {},
      advanced: { launchVia: "default", command: "dangerous-startup" },
    });
    const result = await handlers["ssh:hosts:test"]({ id: "host" });
    expect(result).toMatchObject({ ok: false });
    expect(sshManager.createSession).not.toHaveBeenCalled();
  });

  test("a Built-in connection test never executes the host startup command", async () => {
    const { handlers, sshManager, state } = fixture();
    state.ssh.hosts.push({
      id: "host",
      name: "built-in",
      auth: {},
      advanced: { launchVia: "ssh2", command: "dangerous-startup" },
    });
    expect(await handlers["ssh:hosts:test"]({ id: "host" })).toMatchObject({ ok: true });
    expect(sshManager.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        inlineHost: expect.objectContaining({ advanced: expect.objectContaining({ command: undefined }) }),
      }),
    );
    expect(sshManager.stop).toHaveBeenCalledTimes(1);
  });
});
