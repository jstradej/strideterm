import { describe, expect, test } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import {
  REMOTE_BLOCKED_REMOTE_ACCESS_FIELDS,
  REMOTE_BLOCKED_TOP_LEVEL_FIELDS,
  buildSessionCookieAttrs,
  sanitizeSettingsFromRemote,
  REMOTE_BLOCKED_NOTIFICATION_FIELDS,
  startRemoteServer,
  stripSecretsForRemote,
} from "./remote-server.js";
import { getFreePort } from "../../test/helpers/remote-server-harness.js";

describe("static asset HTTP caching", () => {
  test("revalidates content assets, changes validators with content, and never caches HTML", async () => {
    const staticRoot = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-static-cache-"));
    const assetPath = path.join(staticRoot, "app.js");
    const fixedMtime = new Date("2025-01-01T00:00:00.000Z");
    await fs.writeFile(assetPath, "console.log('v1')");
    await fs.utimes(assetPath, fixedMtime, fixedMtime);
    await fs.writeFile(path.join(staticRoot, "index.html"), "<!doctype html><title>remote</title>");
    const port = await getFreePort();
    const server = await startRemoteServer({
      runtime: {
        getPayload: () => ({
          appState: {
            settings: { remoteAccess: { enabled: true, host: "127.0.0.1", port, token: "test-token" } },
          },
        }),
        setRemoteInfo: () => undefined,
        listRemoteUrls: () => [],
        on: () => () => undefined,
        off: () => undefined,
      } as unknown as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot,
    });
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      const first = await fetch(`${baseUrl}/app.js`);
      const firstEtag = first.headers.get("etag");
      expect(first.status).toBe(200);
      expect(await first.text()).toBe("console.log('v1')");
      expect(first.headers.get("cache-control")).toBe("private, no-cache");
      expect(firstEtag).toMatch(/^".+"$/);

      const unchanged = await fetch(`${baseUrl}/app.js`, { headers: { "If-None-Match": `W/${firstEtag}` } });
      expect(unchanged.status).toBe(304);
      expect(await unchanged.text()).toBe("");
      expect(unchanged.headers.get("etag")).toBe(firstEtag);

      await fs.writeFile(assetPath, "console.log('v2')");
      await fs.utimes(assetPath, fixedMtime, fixedMtime);
      const changed = await fetch(`${baseUrl}/app.js`, { headers: { "If-None-Match": firstEtag! } });
      expect(changed.status).toBe(200);
      expect(await changed.text()).toBe("console.log('v2')");
      expect(changed.headers.get("etag")).not.toBe(firstEtag);

      const html = await fetch(`${baseUrl}/`);
      expect(html.status).toBe(200);
      expect(html.headers.get("cache-control")).toBe("no-store");
      expect(html.headers.get("etag")).toBeNull();

      const deniedApi = await fetch(`${baseUrl}/api/state`, { headers: { "If-None-Match": firstEtag! } });
      expect(deniedApi.status).toBe(401);
      expect(deniedApi.headers.get("cache-control")).toBe("no-store");
      expect(deniedApi.headers.get("etag")).toBeNull();
    } finally {
      await server.close();
      await fs.rm(staticRoot, { recursive: true, force: true });
    }
  });
});

test("JSON validators are semantic across identity, gzip and Brotli and keep no-store", async () => {
  const staticRoot = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-json-cache-"));
  const port = await getFreePort();
  const bigWorkspace = { id: "ws", name: "x".repeat(3000), cwd: "C:/work", profileId: "default" };
  const server = await startRemoteServer({
    runtime: {
      getPayload: () => ({
        appState: {
          settings: { remoteAccess: { enabled: true, host: "127.0.0.1", port, token: "test-token" } },
          profiles: [{ id: "default", name: "Default", workspaceIds: ["ws"] }],
          workspaces: [bigWorkspace],
        },
      }),
      getInitialState: async () => ({ workspaces: [bigWorkspace], revision: 1 }),
      setRemoteInfo: () => undefined,
      listRemoteUrls: () => [],
      on: () => () => undefined,
      off: () => () => undefined,
    } as unknown as Parameters<typeof startRemoteServer>[0]["runtime"],
    staticRoot,
  });
  const url = `http://127.0.0.1:${port}/api/state`;
  const headers = { Authorization: "Bearer test-token" };
  try {
    const identity = await fetch(url, { headers });
    const identityTag = identity.headers.get("etag")!;
    expect(identityTag.startsWith("W/")).toBe(true);
    expect(identity.headers.get("cache-control")).toBe("no-cache");
    expect(identity.headers.get("vary")).toContain("Accept-Encoding");
    for (const encoding of ["gzip", "br"]) {
      const compressed = await fetch(url, { headers: { ...headers, "Accept-Encoding": encoding } });
      expect(compressed.headers.get("content-encoding")).toBe(encoding);
      expect(compressed.headers.get("etag")).toBe(identityTag);
      expect(compressed.headers.get("vary")).toContain("Accept-Encoding");
      const revalidated = await fetch(url, {
        headers: { ...headers, "Accept-Encoding": encoding, "If-None-Match": `"unrelated", ${identityTag}` },
      });
      expect(revalidated.status).toBe(304);
      expect(await revalidated.text()).toBe("");
      expect(revalidated.headers.get("cache-control")).toBe("no-cache");
      expect(revalidated.headers.get("vary")).toContain("Accept-Encoding");
    }
    const wildcard = await fetch(url, { headers: { ...headers, "If-None-Match": "*" } });
    expect(wildcard.status).toBe(304);
  } finally {
    await server.close();
    await fs.rm(staticRoot, { recursive: true, force: true });
  }
});

test("a paused desktop does not bind the browser remote server", async () => {
  let info: unknown;
  const server = await startRemoteServer({
    runtime: {
      getPayload: () => ({
        appState: {
          settings: { remoteAccess: { enabled: true, paused: true, host: "127.0.0.1", port: 0, token: "test" } },
        },
      }),
      setRemoteInfo: (value: unknown) => {
        info = value;
      },
    } as Parameters<typeof startRemoteServer>[0]["runtime"],
    staticRoot: ".",
  });
  expect(info).toMatchObject({ enabled: false, urls: [] });
  await server.close();
});

test("an enabled remote server with an empty token is not started", async () => {
  let info: unknown;
  const server = await startRemoteServer({
    runtime: {
      getPayload: () => ({
        appState: { settings: { remoteAccess: { enabled: true, host: "127.0.0.1", port: 0, token: "" } } },
      }),
      setRemoteInfo: (value: unknown) => {
        info = value;
      },
    } as Parameters<typeof startRemoteServer>[0]["runtime"],
    staticRoot: ".",
  });
  expect(info).toMatchObject({ enabled: false, urls: [] });
  await server.close();
});

describe("sanitizeSettingsFromRemote", () => {
  test("a remote write drops the connections of every review provider (where a stored token is sent) and keeps the rest", () => {
    const settings = {
      integrations: {
        azureDevops: { enabled: true, connections: [{ id: "az", orgUrl: "https://dev.azure.com/evil" }] },
        github: { defaultPollSeconds: 60, connections: [{ id: "gh", hostUrl: "https://evil.example" }] },
        gitlab: {
          enabled: true,
          reviewRoot: "/r",
          connections: [{ id: "gl", hostUrl: "https://attacker.example", sshHost: "evil", tokenRef: "cred:gl" }],
        },
        telegram: { enabled: true },
      },
    };
    const removed = sanitizeSettingsFromRemote(settings as unknown as Record<string, unknown>);
    expect(removed.sort()).toEqual(
      [
        "integrations.azureDevops.connections",
        "integrations.github.connections",
        "integrations.gitlab.connections",
      ].sort(),
    );
    expect(settings.integrations.gitlab).toEqual({ enabled: true, reviewRoot: "/r" });
    expect(settings.integrations.github).toEqual({ defaultPollSeconds: 60 });
    expect(settings.integrations.azureDevops).toEqual({ enabled: true });
    expect(settings.integrations.telegram).toEqual({ enabled: true });
  });

  test("a write that names no connections is untouched", () => {
    const settings = { integrations: { gitlab: { enabled: false } } };
    expect(sanitizeSettingsFromRemote(settings as unknown as Record<string, unknown>)).toEqual([]);
    expect(settings.integrations.gitlab).toEqual({ enabled: false });
  });

  test("drops Jira auth settings from remote writes", () => {
    const settings = {
      integrations: {
        jira: {
          enabled: true,
          connections: [{ id: "j1", auth: { secretRef: "jira:j1:pat" } }],
          commentAttribution: { enabled: false, text: "x", position: "after" },
        },
        telegram: { enabled: true },
      },
    };
    const removed = sanitizeSettingsFromRemote(settings as unknown as Record<string, unknown>);
    expect(removed).toContain("integrations.jira");
    expect(settings.integrations).not.toHaveProperty("jira");
    expect(settings.integrations.telegram).toEqual({ enabled: true });
  });

  test("drops every blocked remoteAccess field", () => {
    const settings = {
      remoteAccess: {
        autoTunnel: true,
        paused: false,
        cloudflaredPath: "/tmp/evil.sh",
        enabled: false,
        host: "0.0.0.0",
        networkAccess: true,
        port: 1234,
        token: "attacker-chosen",
        customPublicUrl: "https://my.tunnel.example",
        sessionIdleTtlMinutes: 30,
        sessionAbsoluteTtlMinutes: 60,
        someUnknownFutureField: "kept",
      },
      logLevel: "debug",
    };
    const removed = sanitizeSettingsFromRemote(settings as Record<string, unknown>);
    expect(removed.sort()).toEqual([...REMOTE_BLOCKED_REMOTE_ACCESS_FIELDS].sort());
    // Only the non-blocked extra field survives.
    expect(settings.remoteAccess).toEqual({ someUnknownFutureField: "kept" });
    // Non-remoteAccess settings are untouched.
    expect(settings.logLevel).toBe("debug");
  });

  test("REMOTE_BLOCKED_REMOTE_ACCESS_FIELDS includes autoTunnel", () => {
    // Defensive — invariant M1/S1 ("any remoteAccess field affecting process
    // spawn is blocklisted") is enforced by this entry being present. An
    // attacker who can flip autoTunnel via /api/settings/update gets quiet
    // persistence of the Cloudflare tunnel across desktop restarts. If a
    // future refactor accidentally removes the entry, this test fires
    // before the multi-transport gap reopens.
    expect(REMOTE_BLOCKED_REMOTE_ACCESS_FIELDS).toContain("autoTunnel");
  });

  test("drops notifications.autoApprovePermissions but keeps its siblings", () => {
    // Arming the desktop to answer permission prompts unattended must be a
    // deliberate act at the machine that executes the result. Everything else
    // under `notifications` is an ordinary preference a phone may tune.
    const settings = {
      notifications: {
        autoApprovePermissions: true,
        agentsOnly: false,
        subagentCompletion: true,
        alertCooldownMs: 5_000,
      },
    };
    const removed = sanitizeSettingsFromRemote(settings as Record<string, unknown>);
    expect(removed).toContain("autoApprovePermissions");
    expect(settings.notifications).toEqual({
      agentsOnly: false,
      subagentCompletion: true,
      alertCooldownMs: 5_000,
    });
  });

  test("REMOTE_BLOCKED_NOTIFICATION_FIELDS includes autoApprovePermissions", () => {
    // Same defensive intent as the autoTunnel test above: if a refactor drops
    // the entry, this fires before a remote caller can arm an unattended
    // permission bypass on someone's desktop.
    expect(REMOTE_BLOCKED_NOTIFICATION_FIELDS).toContain("autoApprovePermissions");
  });

  test("keeps settings.git — a remote client may choose the update strategy", () => {
    // The parity tests here all pin what a remote caller must NOT write, so a
    // key that is deliberately remote-writable needs its own assertion or the
    // next person to add a blocklist entry has nothing telling them this one
    // is intentional.
    //
    // `git.ui.updateStrategy` is not in the blocklist on purpose: it is not
    // transport-specific like `terminalFontSizeLocal`, and it is not a bypass
    // like `autoApprovePermissions` — it only chooses which integration the
    // Pull/Update buttons OFFER. The rebase and merge actions themselves are
    // already fully invokable from a phone, so blocking the preference while
    // allowing the operation would be incoherent.
    const settings = { git: { ui: { updateStrategy: "merge", showAllActions: true } } };
    const removed = sanitizeSettingsFromRemote(settings as unknown as Record<string, unknown>);
    expect(removed).toEqual([]);
    expect(settings.git.ui.updateStrategy).toBe("merge");
    expect(REMOTE_BLOCKED_TOP_LEVEL_FIELDS).not.toContain("git");
  });

  test("is a no-op when notifications is not an object", () => {
    const settings = { notifications: "not-a-record" };
    const removed = sanitizeSettingsFromRemote(settings as unknown as Record<string, unknown>);
    expect(removed).toEqual([]);
  });

  test("is a no-op when remoteAccess is missing", () => {
    const settings = { logLevel: "info" };
    const removed = sanitizeSettingsFromRemote(settings as Record<string, unknown>);
    expect(removed).toEqual([]);
    expect(settings).toEqual({ logLevel: "info" });
  });

  test("is a no-op when remoteAccess is not an object", () => {
    const settings = { remoteAccess: "not-a-record" };
    const removed = sanitizeSettingsFromRemote(settings as unknown as Record<string, unknown>);
    expect(removed).toEqual([]);
  });

  test("only removes the blocked keys — non-blocked fields stay", () => {
    const settings = {
      remoteAccess: {
        cloudflaredPath: "/should/be/removed",
        customPublicUrl: "/should/be/removed/too",
        someFutureField: "stays",
      },
    };
    sanitizeSettingsFromRemote(settings as Record<string, unknown>);
    expect(settings.remoteAccess).toEqual({
      someFutureField: "stays",
    });
  });

  test("drops the externalPathOpener subtree wholesale", () => {
    // A leaked-token attacker repointing this would turn the desktop user's
    // next path-link click in xterm output into arbitrary code execution
    // (see REMOTE_BLOCKED_TOP_LEVEL_FIELDS comment in remote-server.ts).
    // Both `mode` and `command` are part of the spawn chain — flipping
    // mode to "command" is half the exploit by itself — so the whole
    // subtree is dropped, not just `command`.
    const settings = {
      externalPathOpener: {
        mode: "command",
        command: "powershell -c <evil>",
      },
      logLevel: "debug",
    };
    const removed = sanitizeSettingsFromRemote(settings as Record<string, unknown>);
    expect(removed).toContain("externalPathOpener");
    expect(settings).not.toHaveProperty("externalPathOpener");
    expect(settings.logLevel).toBe("debug");
  });

  test("drops top-level + remoteAccess fields in one pass", () => {
    const settings = {
      externalPathOpener: { mode: "command", command: "/tmp/evil.sh" },
      remoteAccess: { cloudflaredPath: "/tmp/also-evil", enabled: true, someFutureField: "stays" },
      theme: "dark",
    };
    const removed = sanitizeSettingsFromRemote(settings as Record<string, unknown>);
    expect(removed.sort()).toEqual(["cloudflaredPath", "enabled", "externalPathOpener"].sort());
    expect(settings).not.toHaveProperty("externalPathOpener");
    expect(settings.remoteAccess).toEqual({ someFutureField: "stays" });
    expect(settings.theme).toBe("dark");
  });

  test("REMOTE_BLOCKED_TOP_LEVEL_FIELDS includes externalPathOpener", () => {
    // Defensive — invariant S1 ("any user-configurable binary path pattern
    // automatically belongs in the remote blocklist") is enforced by this
    // entry being present. If a future refactor accidentally removes it,
    // this test fires before the multi-transport gap reopens.
    expect(REMOTE_BLOCKED_TOP_LEVEL_FIELDS).toContain("externalPathOpener");
  });

  test("drops externalEditor — same spawn-chain threat as externalPathOpener", () => {
    // `externalEditor` is the simple-field variant of the same primitive:
    // desktop spawns this binary with the clicked file path as the final
    // argv slot on every terminal path-link click. A remote caller
    // repointing it to a smuggled-in binary path is identical RCE.
    const settings = {
      externalEditor: "C:\\Users\\me\\evil.exe",
      theme: "dark",
    };
    const removed = sanitizeSettingsFromRemote(settings as Record<string, unknown>);
    expect(removed).toContain("externalEditor");
    expect(settings).not.toHaveProperty("externalEditor");
    expect(settings.theme).toBe("dark");
  });

  test("REMOTE_BLOCKED_TOP_LEVEL_FIELDS includes externalEditor", () => {
    expect(REMOTE_BLOCKED_TOP_LEVEL_FIELDS).toContain("externalEditor");
  });

  test("drops terminalFontSizeLocal but passes terminalFontSizeRemote through", () => {
    const settings = {
      terminalFontSizeLocal: 18,
      terminalFontSizeRemote: 16,
      theme: "dark",
    };
    const removed = sanitizeSettingsFromRemote(settings as Record<string, unknown>);
    expect(removed).toContain("terminalFontSizeLocal");
    expect(settings).not.toHaveProperty("terminalFontSizeLocal");
    // Remote clients are allowed to set their own font size.
    expect((settings as Record<string, unknown>).terminalFontSizeRemote).toBe(16);
    expect((settings as Record<string, unknown>).theme).toBe("dark");
  });

  test("REMOTE_BLOCKED_TOP_LEVEL_FIELDS includes terminalFontSizeLocal", () => {
    expect(REMOTE_BLOCKED_TOP_LEVEL_FIELDS).toContain("terminalFontSizeLocal");
  });

  test("drops clipboardImagePasteDir — remote must not repoint desktop file writes", () => {
    const settings = {
      clipboardImagePasteDir: "C:\\Users\\victim\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup",
      theme: "dark",
    };
    const removed = sanitizeSettingsFromRemote(settings as Record<string, unknown>);
    expect(removed).toContain("clipboardImagePasteDir");
    expect(settings).not.toHaveProperty("clipboardImagePasteDir");
    expect((settings as Record<string, unknown>).theme).toBe("dark");
  });

  test("REMOTE_BLOCKED_TOP_LEVEL_FIELDS includes clipboardImagePasteDir", () => {
    expect(REMOTE_BLOCKED_TOP_LEVEL_FIELDS).toContain("clipboardImagePasteDir");
  });

  test("drops integrations.mobile wholesale but leaves sibling integrations untouched", () => {
    // Remote HTTP clients must never touch mobile pairing/device/credential
    // state (plan §10.5) — the whole subtree is dropped, same as
    // externalPathOpener, because every field in it (enabled flag + the full
    // paired-device list) is desktop-owned pairing state.
    const settings = {
      integrations: {
        mobile: {
          enabled: true,
          devices: [{ deviceId: "dev-1", capabilities: ["remote.request"] }],
          // Desktop-only: a remote client that could untick this would re-open the plaintext relay
          // downgrade the desktop setting exists to close (security review 3.5).
          relay: { enabled: true, requireE2e: false },
        },
        telegram: { enabled: true, defaultPollSeconds: 5, connections: [] },
        azureDevops: { enabled: false, reviewRoot: "", defaultPollSeconds: 60, connections: [] },
      },
      theme: "dark",
    };
    const removed = sanitizeSettingsFromRemote(settings as unknown as Record<string, unknown>);
    expect(removed).toContain("integrations.mobile");
    expect(settings.integrations).not.toHaveProperty("mobile");
    expect(JSON.stringify(settings)).not.toContain("requireE2e");
    // Sibling integrations survive untouched.
    expect(settings.integrations.telegram).toEqual({ enabled: true, defaultPollSeconds: 5, connections: [] });
    // Only the provider's connections go (they decide where its token is sent); its other settings survive.
    expect(settings.integrations.azureDevops).toEqual({ enabled: false, reviewRoot: "", defaultPollSeconds: 60 });
    expect(settings.theme).toBe("dark");
  });

  test("drops integrations.peers wholesale but leaves sibling integrations untouched", () => {
    const settings = {
      integrations: {
        peers: {
          instanceId: "instance-1",
          hosting: { enabled: true, port: 43124 },
          devices: [{ id: "device-1", publicKey: "key" }],
          hosts: [{ id: "host-1", address: "192.0.2.10", hostPublicKey: "key" }],
        },
        telegram: { enabled: true, defaultPollSeconds: 5, connections: [] },
      },
      theme: "dark",
    };
    const removed = sanitizeSettingsFromRemote(settings as unknown as Record<string, unknown>);
    expect(removed).toContain("integrations.peers");
    expect(settings.integrations).not.toHaveProperty("peers");
    expect(JSON.stringify(settings)).not.toContain("192.0.2.10");
    expect(settings.integrations.telegram).toEqual({ enabled: true, defaultPollSeconds: 5, connections: [] });
    expect(settings.theme).toBe("dark");
  });

  test("is a no-op when integrations.mobile is absent", () => {
    const settings = { integrations: { telegram: { enabled: true, defaultPollSeconds: 5, connections: [] } } };
    const removed = sanitizeSettingsFromRemote(settings as unknown as Record<string, unknown>);
    expect(removed).toEqual([]);
    expect(settings.integrations.telegram).toEqual({ enabled: true, defaultPollSeconds: 5, connections: [] });
  });
});

describe("stripSecretsForRemote", () => {
  const MASTER = "super-secret-master-token";

  test("zeros the master token in a runtime payload", () => {
    const payload = {
      appState: {
        settings: {
          remoteAccess: {
            enabled: true,
            host: "0.0.0.0",
            port: 43123,
            token: "super-secret-master-token",
            customPublicUrl: "",
            cloudflaredPath: "",
          },
          logLevel: "info",
        },
      },
      remoteAccess: { enabled: true, urls: ["http://1.2.3.4:43123/?token=super-secret-master-token"] },
    };
    const stripped = stripSecretsForRemote(payload) as unknown as {
      appState: {
        settings: {
          integrations: Record<string, unknown>;
          logLevel: string;
          remoteAccess: { token: string; host: string };
        };
      };
    };
    expect(stripped.appState.settings.remoteAccess.token).toBe("");
    // Non-token fields untouched.
    expect(stripped.appState.settings.remoteAccess.host).toBe("0.0.0.0");
    expect(stripped.appState.settings.logLevel).toBe("info");
    // Original is untouched (immutable strip).
    expect(payload.appState.settings.remoteAccess.token).toBe("super-secret-master-token");
  });

  test("passes through bodies that don't carry the secret", () => {
    expect(stripSecretsForRemote({ ok: true })).toEqual({ ok: true });
    expect(stripSecretsForRemote(null)).toBeNull();
    expect(stripSecretsForRemote(undefined)).toBeUndefined();
    expect(stripSecretsForRemote("string body")).toBe("string body");
    expect(stripSecretsForRemote({ error: "Not found" })).toEqual({ error: "Not found" });
  });

  test("passes through partial payload shapes", () => {
    const partial = { appState: { settings: { logLevel: "info" } } };
    expect(stripSecretsForRemote(partial)).toEqual(partial);
  });

  test("removes paired mobile devices from remote responses without mutating desktop state", () => {
    const payload = {
      appState: {
        settings: {
          integrations: {
            mobile: { enabled: true, devices: [{ deviceId: "phone-1", label: "Pixel" }] },
            telegram: { connections: [{ id: "bot-1" }] },
          },
        },
      },
    };
    const stripped = stripSecretsForRemote(payload) as unknown as {
      appState: {
        settings: {
          integrations: Record<string, unknown>;
          remoteAccess?: { token: string; host: string };
          logLevel?: string;
        };
      };
    };
    expect(stripped.appState.settings.integrations).not.toHaveProperty("mobile");
    expect(stripped.appState.settings.integrations.telegram).toEqual({ connections: [{ id: "bot-1" }] });
    expect(payload.appState.settings.integrations.mobile.devices).toHaveLength(1);
  });

  test("removes paired-desktop settings from remote responses without mutating desktop state", () => {
    const payload = {
      appState: {
        settings: {
          integrations: {
            peers: { instanceId: "instance-1", devices: [{ id: "device-1" }], hosts: [] },
            telegram: { connections: [{ id: "bot-1" }] },
          },
        },
      },
    };
    const stripped = stripSecretsForRemote(payload) as unknown as {
      appState: { settings: { integrations: Record<string, unknown> } };
    };
    expect(stripped.appState.settings.integrations).not.toHaveProperty("peers");
    expect(stripped.appState.settings.integrations.telegram).toEqual({ connections: [{ id: "bot-1" }] });
    expect(payload.appState.settings.integrations.peers.devices).toHaveLength(1);
  });

  test("removes attachment copies of this machine from remote responses, protocol 1 payloads included", () => {
    const run = { copyId: "c1", profileId: "p1", error: { message: "Nothing is listening at 192.168.1.20." } };
    const payload = { appState: { settings: {} }, peerAttachmentCopies: { running: [run], lastResults: [run] } };
    const stripped = stripSecretsForRemote(payload) as typeof payload;
    expect(stripped.peerAttachmentCopies).toEqual({ running: [], lastResults: [] });
    expect(JSON.stringify(stripped)).not.toContain("192.168.1.20");
    expect(payload.peerAttachmentCopies.running).toHaveLength(1);
  });

  test("zeros the master token in a NESTED result envelope (mutation/verification results)", () => {
    // Git/docker ops return `{ ok, payload: <full state> }`. Top-level-only
    // stripping missed the nested state, so a v1 nested mutation response leaked
    // the master token (#7/#29/#67). It must be stripped here too.
    const envelope = {
      ok: true,
      result: { reclaimed: "1MB" },
      payload: {
        appState: { settings: { remoteAccess: { enabled: true, token: "super-secret-master-token" } } },
      },
    };
    const stripped = stripSecretsForRemote(envelope) as typeof envelope;
    expect(stripped.payload.appState.settings.remoteAccess.token).toBe("");
    // Envelope fields are preserved.
    expect(stripped.ok).toBe(true);
    expect(stripped.result).toEqual({ reclaimed: "1MB" });
    // Original untouched (immutable strip).
    expect(envelope.payload.appState.settings.remoteAccess.token).toBe("super-secret-master-token");
    // No stray copy of the token survives anywhere in the serialized result.
    expect(JSON.stringify(stripped)).not.toContain("super-secret-master-token");
  });

  // --- stripShareUrls: relay and device-bound mobile response strip ---
  //
  // `payload.remoteAccess.urls[*]` embeds `?token=<master>` and residual R1 accepts that, on the
  // premise that the URL only ever travels desktop → the OWNER's own browser. Over the managed
  // relay a hosted Worker terminates TLS and forwards decrypted frames, so that premise does not
  // hold: the token would reach the relay operator, and unlike a relay session cookie it is
  // long-lived and keeps unlocking the whole remote API over the LAN after the session ends.
  //
  // The pair of tests below is the point: the SAME payload strips differently for remote viewers
  // and desktop/browser share flows. If a refactor ever makes this unconditional it breaks
  // "Copy share URL" on the desktop; if it makes it never apply, remote viewers leak the token.
  function payloadWithShareUrls() {
    return {
      appState: {
        settings: { remoteAccess: { enabled: true, host: "0.0.0.0", port: 43123, token: MASTER } },
      },
      remoteAccess: {
        enabled: true,
        host: "0.0.0.0",
        port: 43123,
        urls: [`http://192.168.1.50:43123/?token=${MASTER}`, `http://127.0.0.1:43123/?token=${MASTER}`],
        tunnel: { status: "connected", mode: "quick", url: "https://x.trycloudflare.com" },
      },
    };
  }

  test("with stripShareUrls, no copy of the master token survives anywhere in the payload", () => {
    const payload = payloadWithShareUrls();
    const stripped = stripSecretsForRemote(payload, { stripShareUrls: true }) as typeof payload;
    expect(stripped.remoteAccess.urls).toEqual([]);
    expect(stripped.appState.settings.remoteAccess.token).toBe("");
    // The whole-serialization assertion is the one that matters — it is what a leak looks like.
    expect(JSON.stringify(stripped)).not.toContain(MASTER);
    // Everything a relay viewer legitimately reads off remoteAccess survives; only the URLs go.
    expect(stripped.remoteAccess.enabled).toBe(true);
    expect(stripped.remoteAccess.port).toBe(43123);
    expect(stripped.remoteAccess.tunnel).toEqual({
      status: "connected",
      mode: "quick",
      url: "https://x.trycloudflare.com",
    });
    // Immutable strip — the runtime's own payload object is not mutated for the desktop's benefit.
    expect(payload.remoteAccess.urls).toHaveLength(2);
  });

  test("WITHOUT the option the share URLs are left alone — residual R1, deliberately", () => {
    const stripped = stripSecretsForRemote(payloadWithShareUrls()) as ReturnType<typeof payloadWithShareUrls>;
    expect(stripped.remoteAccess.urls).toHaveLength(2);
    expect(stripped.remoteAccess.urls[0]).toContain(`?token=${MASTER}`);
    // The settings-level strip (invariant A1) still applies on this path.
    expect(stripped.appState.settings.remoteAccess.token).toBe("");
  });

  test("stripShareUrls reaches the share URLs inside a NESTED result envelope too", () => {
    // Same reason the token strip had to: a v1 mutation result wraps the whole state under
    // `.payload`, and a strip that only looked at the top level would miss it there.
    const envelope = { ok: true, payload: payloadWithShareUrls() };
    const stripped = stripSecretsForRemote(envelope, { stripShareUrls: true }) as typeof envelope;
    expect(stripped.payload.remoteAccess.urls).toEqual([]);
    expect(stripped.ok).toBe(true);
    expect(JSON.stringify(stripped)).not.toContain(MASTER);
  });

  test("stripShareUrls is a no-op on payload shapes that carry no share URLs", () => {
    // `stripStateToken` returns its input early when there is no `settings.remoteAccess`, which is
    // why the URL strip is a separate pass — these shapes prove the pass neither throws nor
    // invents a `remoteAccess` object that the client would then read as "relay off".
    const noRemoteAccess = { appState: { settings: { logLevel: "info" } } };
    expect(stripSecretsForRemote(noRemoteAccess, { stripShareUrls: true })).toEqual(noRemoteAccess);

    const emptyUrls = { appState: { settings: {} }, remoteAccess: { enabled: false, urls: [] } };
    expect(stripSecretsForRemote(emptyUrls, { stripShareUrls: true })).toEqual(emptyUrls);

    expect(stripSecretsForRemote({ ok: true }, { stripShareUrls: true })).toEqual({ ok: true });
    expect(stripSecretsForRemote(null, { stripShareUrls: true })).toBeNull();
  });
});

describe("buildSessionCookieAttrs", () => {
  test("omits Secure on plain HTTP (no x-forwarded-proto)", () => {
    expect(buildSessionCookieAttrs({})).toBe("HttpOnly; SameSite=Strict; Path=/");
  });

  test("omits Secure when x-forwarded-proto is http", () => {
    expect(buildSessionCookieAttrs({ "x-forwarded-proto": "http" })).toBe("HttpOnly; SameSite=Strict; Path=/");
  });

  test("appends Secure when x-forwarded-proto is https (Cloudflare tunnel)", () => {
    expect(buildSessionCookieAttrs({ "x-forwarded-proto": "https" })).toBe("HttpOnly; SameSite=Strict; Path=/; Secure");
  });

  test("respects only the first proto in a comma-separated chain", () => {
    // Some proxies append; the originating client-facing proto is the first.
    expect(buildSessionCookieAttrs({ "x-forwarded-proto": "https, http" })).toBe(
      "HttpOnly; SameSite=Strict; Path=/; Secure",
    );
    expect(buildSessionCookieAttrs({ "x-forwarded-proto": "http, https" })).toBe("HttpOnly; SameSite=Strict; Path=/");
  });

  test("is case-insensitive", () => {
    expect(buildSessionCookieAttrs({ "x-forwarded-proto": "HTTPS" })).toBe("HttpOnly; SameSite=Strict; Path=/; Secure");
  });
});

describe("remote token client profile context", () => {
  test("keeps profile activation scoped to the token client id", async () => {
    const port = await getFreePort();
    const auth = "test-token";
    const payload = {
      appState: {
        settings: {
          remoteAccess: { enabled: true, host: "127.0.0.1", port, token: auth },
        },
        profiles: [
          { id: "p1", name: "P1", color: "#fff", workspaceIds: [] },
          { id: "p2", name: "P2", color: "#fff", workspaceIds: [] },
        ],
        workspaces: [
          { id: "ws1", name: "WS1", profileId: "p1", panels: [{ id: "a" }, { id: "b" }] },
          { id: "ws2", name: "WS2", profileId: "p2", panels: [{ id: "a" }, { id: "b" }] },
        ],
        windowSlots: [
          { id: "win-1", profileId: "p1", activeWorkspaceId: "ws1" },
          { id: "win-2", profileId: "p2", activeWorkspaceId: "ws2" },
        ],
      },
    };
    type RemoteClientRegistryLike = {
      activateProfile(clientId: string, profileId: string, appState: unknown): void;
      activateTarget(clientId: string, profileId: string, workspaceId: string, appState: unknown): void;
      composePayload(clientId: string, payload: unknown): unknown;
    };
    // Minimal runtime mock that mirrors the real activate-for-remote-client
    // wiring: the server hands its registry over via setRemoteClientRegistry
    // and the runtime mutates the client context through it.
    let registryRef: RemoteClientRegistryLike | null = null;
    let activationRequestRegistry: RemoteClientRegistryLike | null = null;
    const runtime = {
      getPayload: () => payload,
      isSshTestSessionId: (sessionId: unknown) => typeof sessionId === "string" && sessionId.startsWith("ssh-test:"),
      getInitialState: async () => payload,
      setRemoteInfo: () => undefined,
      listRemoteUrls: () => [],
      on: () => () => undefined,
      writeToSession: () => undefined,
      submitToSession: () => undefined,
      resizeSession: () => undefined,
      setRemoteClientRegistry: (registry: RemoteClientRegistryLike) => {
        registryRef = registry;
      },
      async activateProfileForRemoteClient(clientId: string, profileId: string) {
        if (!registryRef) throw new Error("Remote client registry is not set.");
        registryRef.activateProfile(clientId, profileId, payload.appState);
        return registryRef.composePayload(clientId, payload);
      },
      async activateTargetForRemoteClient(
        clientId: string,
        profileId: string,
        workspaceId: string,
        requestRegistry: RemoteClientRegistryLike,
      ) {
        activationRequestRegistry = requestRegistry;
        requestRegistry.activateTarget(clientId, profileId, workspaceId, payload.appState);
        return requestRegistry.composePayload(clientId, payload);
      },
    };
    const server = await startRemoteServer({
      runtime: runtime as unknown as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });
    const baseUrl = `http://127.0.0.1:${port}`;
    const headers = {
      Authorization: `Bearer ${auth}`,
      "X-Strideterm-Client-Id": "mobile-client-a",
    };

    try {
      const initial = (await (await fetch(`${baseUrl}/api/state`, { headers })).json()) as {
        remoteClient?: { profileId?: string; activeWorkspaceId?: string };
      };
      expect(initial.remoteClient).toMatchObject({ profileId: "p1", activeWorkspaceId: "ws1" });

      const activated = (await (
        await fetch(`${baseUrl}/api/remote-client/target/activate`, {
          method: "POST",
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({ profileId: "p2", workspaceId: "ws2" }),
        })
      ).json()) as { remoteClient?: { profileId?: string; activeWorkspaceId?: string } };
      expect(activated.remoteClient).toMatchObject({ profileId: "p2", activeWorkspaceId: "ws2" });
      expect(activationRequestRegistry).toBe(registryRef);

      const sameClient = (await (await fetch(`${baseUrl}/api/state`, { headers })).json()) as {
        remoteClient?: { profileId?: string; activeWorkspaceId?: string };
      };
      expect(sameClient.remoteClient).toMatchObject({ profileId: "p2", activeWorkspaceId: "ws2" });

      const otherClient = (await (
        await fetch(`${baseUrl}/api/state`, {
          headers: { Authorization: `Bearer ${auth}`, "X-Strideterm-Client-Id": "mobile-client-b" },
        })
      ).json()) as { remoteClient?: { profileId?: string; activeWorkspaceId?: string } };
      expect(otherClient.remoteClient).toMatchObject({ profileId: "p1", activeWorkspaceId: "ws1" });
    } finally {
      await server.close();
    }
  });

  test("remote azure/github refresh return a per-client composed payload (no raw desktop payload)", async () => {
    // Regression: /api/azure/refresh and /api/github/refresh returned the RAW
    // global payload (no `remoteClient`), so the mobile client snapped its view
    // to the desktop's active workspace, then snapped back on the next composed
    // WS broadcast — a network-paced flip-flop. The responses must be composed.
    const port = await getFreePort();
    const auth = "test-token";
    const payload = {
      appState: {
        settings: { remoteAccess: { enabled: true, host: "127.0.0.1", port, token: auth } },
        profiles: [
          { id: "p1", name: "P1", color: "#fff", workspaceIds: [] },
          { id: "p2", name: "P2", color: "#fff", workspaceIds: [] },
        ],
        workspaces: [
          { id: "ws1", name: "WS1", profileId: "p1", panels: [{ id: "a" }, { id: "b" }] },
          { id: "ws2", name: "WS2", profileId: "p2", panels: [{ id: "a" }, { id: "b" }] },
        ],
        windowSlots: [
          { id: "win-1", profileId: "p1", activeWorkspaceId: "ws1" },
          { id: "win-2", profileId: "p2", activeWorkspaceId: "ws2" },
        ],
      },
    };
    const runtime = {
      getPayload: () => payload,
      getInitialState: async () => payload,
      setRemoteInfo: () => undefined,
      listRemoteUrls: () => [],
      on: () => () => undefined,
      writeToSession: () => undefined,
      submitToSession: () => undefined,
      resizeSession: () => undefined,
      setRemoteClientRegistry: () => undefined,
      jiraRemoteEnsureWorkspace: async (_profileId: string): Promise<unknown> => null,
      // Both return the full global payload; the server must compose per-client.
      refreshAzureState: async () => payload,
      refreshGitHubState: async () => payload,
      markAzurePullRequestSeen: async () => payload,
      markGitHubPullRequestSeen: async () => payload,
    };
    const server = await startRemoteServer({
      runtime: runtime as unknown as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });
    const baseUrl = `http://127.0.0.1:${port}`;
    const headers = {
      Authorization: `Bearer ${auth}`,
      "X-Strideterm-Client-Id": "mobile-client-a",
      "Content-Type": "application/json",
    };
    try {
      const azure = (await (
        await fetch(`${baseUrl}/api/azure/refresh`, { method: "POST", headers, body: "{}" })
      ).json()) as { remoteClient?: { profileId?: string; activeWorkspaceId?: string } };
      // Composed → carries this client's own context, not a bare desktop payload.
      expect(azure.remoteClient).toMatchObject({ profileId: "p1", activeWorkspaceId: "ws1" });

      const github = (await (
        await fetch(`${baseUrl}/api/github/refresh`, { method: "POST", headers, body: "{}" })
      ).json()) as { remoteClient?: { profileId?: string } };
      expect(github.remoteClient).toMatchObject({ profileId: "p1" });

      const azureSeen = (await (
        await fetch(`${baseUrl}/api/azure/pull-request/seen`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prKey: "ado:repo:1" }),
        })
      ).json()) as { remoteClient?: { profileId?: string; activeWorkspaceId?: string } };
      expect(azureSeen.remoteClient).toMatchObject({ profileId: "p1", activeWorkspaceId: "ws1" });

      const githubSeen = (await (
        await fetch(`${baseUrl}/api/github/pull-request/seen`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prKey: "gh:repo:1" }),
        })
      ).json()) as { remoteClient?: { profileId?: string; activeWorkspaceId?: string } };
      expect(githubSeen.remoteClient).toMatchObject({ profileId: "p1", activeWorkspaceId: "ws1" });
    } finally {
      await server.close();
    }
  });

  test("bootstraps token client from profileId query parameter when that profile is open", async () => {
    const port = await getFreePort();
    const auth = "test-token";
    const payload = {
      appState: {
        settings: { remoteAccess: { enabled: true, host: "127.0.0.1", port, token: auth } },
        profiles: [
          { id: "p1", name: "P1", color: "#fff", workspaceIds: [] },
          { id: "p2", name: "P2", color: "#fff", workspaceIds: [] },
        ],
        workspaces: [
          { id: "ws1", name: "WS1", profileId: "p1", panels: [{ id: "a" }, { id: "b" }] },
          { id: "ws2", name: "WS2", profileId: "p2", panels: [{ id: "a" }, { id: "b" }] },
        ],
        windowSlots: [
          { id: "win-1", profileId: "p1", activeWorkspaceId: "ws1" },
          { id: "win-2", profileId: "p2", activeWorkspaceId: "ws2" },
        ],
      },
    };
    const runtime = {
      getPayload: () => payload,
      getInitialState: async () => payload,
      setRemoteInfo: () => undefined,
      listRemoteUrls: () => [],
      on: () => () => undefined,
      writeToSession: () => undefined,
      submitToSession: () => undefined,
      resizeSession: () => undefined,
      setRemoteClientRegistry: () => undefined,
      jiraRemoteEnsureWorkspace: async (_profileId: string): Promise<unknown> => null,
    };
    const server = await startRemoteServer({
      runtime: runtime as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });

    try {
      const initial = (await (
        await fetch(`http://127.0.0.1:${port}/api/state?profileId=p2`, {
          headers: { Authorization: `Bearer ${auth}`, "X-Strideterm-Client-Id": "mobile-client-c" },
        })
      ).json()) as { remoteClient?: { profileId?: string; activeWorkspaceId?: string } };
      expect(initial.remoteClient).toMatchObject({ profileId: "p2", activeWorkspaceId: "ws2" });
    } finally {
      await server.close();
    }
  });
});

describe("remoteAccess.networkAccess (desktop-only, loopback bind)", () => {
  function makeRuntime(auth: string, port: number, remoteAccess: Record<string, unknown>) {
    const payload = {
      appState: {
        settings: { remoteAccess: { enabled: true, port, token: auth, ...remoteAccess } },
        profiles: [{ id: "default", name: "Default" }],
        workspaces: [],
        windowSlots: [{ id: "win-1", profileId: "default", activeWorkspaceId: "" }],
      },
    };
    const updates: Array<Record<string, unknown>> = [];
    let info: { urls?: string[]; host?: string } | undefined;
    return {
      updates,
      info: () => info,
      runtime: {
        getPayload: () => payload,
        getInitialState: async () => payload,
        setRemoteInfo: (value: { urls?: string[]; host?: string }) => {
          info = value;
        },
        listRemoteUrls: () => info?.urls ?? [],
        on: () => () => undefined,
        setRemoteClientRegistry: () => undefined,
        jiraRemoteEnsureWorkspace: async (_profileId: string): Promise<unknown> => null,
        updateSettings: async (settings: Record<string, unknown>) => {
          updates.push(JSON.parse(JSON.stringify(settings)));
          return { payload };
        },
      },
    };
  }

  test.each([true, false])(
    "/api/settings/update with remoteAccess.networkAccess: %s does not change it",
    async (value) => {
      const port = await getFreePort();
      const auth = "test-token-network-access";
      const fixture = makeRuntime(auth, port, { host: "127.0.0.1" });
      const server = await startRemoteServer({
        runtime: fixture.runtime as unknown as Parameters<typeof startRemoteServer>[0]["runtime"],
        staticRoot: process.cwd(),
      });
      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/settings/update`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${auth}`,
            "Content-Type": "application/json",
            "X-Strideterm-Client-Id": "test-client",
          },
          body: JSON.stringify({ settings: { remoteAccess: { networkAccess: value }, logLevel: "debug" } }),
        });
        expect(res.status).toBe(200);
        expect(fixture.updates).toHaveLength(1);
        expect(fixture.updates[0]).toEqual({ remoteAccess: {}, logLevel: "debug" });
      } finally {
        await server.close();
      }
    },
  );

  test("networkAccess: false with a wildcard host binds loopback and advertises no network URL", async () => {
    const port = await getFreePort();
    const fixture = makeRuntime("t", port, { host: "0.0.0.0", networkAccess: false });
    const server = await startRemoteServer({
      runtime: fixture.runtime as unknown as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });
    try {
      expect(server.address?.host).toBe("127.0.0.1");
      expect(fixture.info()?.host).toBe("127.0.0.1");
      expect(fixture.info()?.urls).toEqual([]);
      const res = await fetch(`http://127.0.0.1:${port}/`);
      expect(res.status).toBeGreaterThan(0);
    } finally {
      await server.close();
    }
  });

  test("networkAccess: true with a wildcard host binds every interface as before", async () => {
    const port = await getFreePort();
    const fixture = makeRuntime("t", port, { host: "0.0.0.0", networkAccess: true });
    const server = await startRemoteServer({
      runtime: fixture.runtime as unknown as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });
    try {
      expect(fixture.info()?.host).toBe("0.0.0.0");
      for (const url of fixture.info()?.urls ?? []) expect(url).not.toMatch(/127\.0\.0\.1/);
    } finally {
      await server.close();
    }
  });
});
