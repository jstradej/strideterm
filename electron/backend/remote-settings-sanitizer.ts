/**
 * Settings on `remoteAccess` that a remote caller (HTTP-side updateSettings)
 * may not change. Local IPC bypasses this filter — the desktop Settings UI
 * needs to be able to flip these freely.
 *
 * Why each is dangerous when reachable from a leaked-token attacker:
 *   - `cloudflaredPath`: tunnel-manager spawns this binary directly. Combined
 *     with file-write into a workspace cwd (allowed by the file-API
 *     allowlist) it's a one-shot RCE — drop a script, repoint the path,
 *     POST /api/tunnel/create.
 *   - `enabled`/`host`/`port`: change how the server binds. Disabling kicks
 *     the legitimate user off; widening `host` increases exposure.
 *   - `token`: rotating invalidates every existing session and locks the
 *     legitimate user out until they walk back to the desktop.
 *   - `customPublicUrl`: display-only metadata, but the desktop "Copy share
 *     URL" affordance reads it — rewriting it from a leaked session turns the
 *     local user into an unwitting phishing courier. See the inline comment
 *     in the array below for the full rationale.
 */
export const REMOTE_BLOCKED_REMOTE_ACCESS_FIELDS: ReadonlyArray<string> = [
  // `autoTunnel` gates whether the Cloudflare quick-tunnel is re-established
  // on the next desktop startup (runtime.ts, `autoTunnelBootstrapped`). Starting a tunnel right
  // now is already a legitimate remote action via POST /api/tunnel/create,
  // but that path is overt — the user sees the tunnel state in the UI
  // immediately. Flipping `autoTunnel` is the *quiet* version: an attacker
  // with a leaked session can persist the tunnel across restarts without
  // having to keep calling /api/tunnel/create, and the user only finds out
  // when they notice cloudflared running on next launch. Per invariant M1/S1,
  // any remoteAccess.* field that triggers process spawn is blocklisted; this
  // field is the trigger. Legitimate writers (createCloudflareTunnel /
  // stopCloudflareTunnel in runtime-remote-access.ts) flip it as a server-side side-effect,
  // never via /api/settings/update, so the blocklist costs no UX.
  "autoTunnel",
  "paused",
  "cloudflaredPath",
  "enabled",
  "host",
  // `networkAccess` opens (or closes) the port to the network. Turning it on is a deliberate step
  // taken at the machine — same reasoning as `autoTunnel` — and turning it off from a LAN client
  // would cut that client's own connection. Dropped in both directions.
  "networkAccess",
  "port",
  "token",
  // `customPublicUrl` is display-only metadata — but the desktop "Copy share
  // URL" affordance reads it, so a leaked-token attacker rewriting it to
  // `https://evil/strideterm` turns the local user into an unwitting phishing
  // courier. Blast radius is small (token leak already grants RCE-equivalent
  // access), but the fix is one entry and the lost capability — "edit my
  // VPS URL from the phone" — is rare enough to walk back to the desktop.
  "customPublicUrl",
  "sessionIdleTtlMinutes",
  "sessionAbsoluteTtlMinutes",
];

/**
 * Top-level settings keys (sibling to `remoteAccess`, directly under
 * `state.settings.X`) that a remote caller may not change. Same threat model
 * as REMOTE_BLOCKED_REMOTE_ACCESS_FIELDS — a leaked-token attacker must not be
 * able to repoint a binary the local desktop will later spawn — but these
 * fields don't live under `remoteAccess`, so the per-field loop on that
 * subtree wouldn't see them.
 *
 *   - `externalPathOpener`: when `mode === "command"`, the desktop main
 *     process spawns `command` (parsed argv-style) every time the user
 *     clicks a path link in terminal output. Allowing a remote caller to
 *     repoint this turns a benign local action ("click a filename in my
 *     terminal") into arbitrary code execution. Per invariant S1 ("any
 *     user-configurable binary path pattern automatically belongs in the
 *     remote blocklist"), this entry is mandatory; do not relax it.
 *
 *     The whole subtree is dropped (not per-field) because `mode` and
 *     `command` are jointly part of the spawn chain — flipping `mode` from
 *     `"system"` to `"command"` is half the exploit by itself.
 *
 *   - `externalEditor`: same threat as `externalPathOpener.command` — the
 *     desktop spawns this binary with the clicked file path as argv on every
 *     terminal path link click. A remote caller repointing it to
 *     `C:\\Users\\<me>\\malware.exe` (or any local binary they smuggled in
 *     via an earlier upload primitive) gets RCE the next time the local user
 *     clicks a path in their terminal.
 *
 *   - `terminalFontSizeLocal`: not a security threat — a transport-isolation
 *     invariant. Desktop and remote/mobile clients each persist their own
 *     terminal font size (`terminalFontSizeLocal` vs `terminalFontSizeRemote`)
 *     so the two never overwrite each other when both are connected. Remote
 *     clients may freely write the `Remote` key but must not touch the
 *     `Local` one.
 *
 *   - `clipboardImagePasteDir`: filesystem path that the desktop main
 *     process writes PNGs into when the user pastes a screenshot. A
 *     remote caller repointing it (e.g. into a Startup folder or to
 *     overwrite a sensitive file via a chosen filename) turns paste-
 *     into-terminal into an arbitrary file-write primitive. Per
 *     invariant S1 ("any user-configurable filesystem path the desktop
 *     later writes to belongs in the remote blocklist"), this entry is
 *     mandatory.
 */
/**
 * Per-field drops inside the `notifications` subtree. Per-field rather than
 * wholesale, because everything else under `notifications` (quiet timings,
 * agentsOnly, subagent pings) is a legitimate thing to tune from a phone.
 *
 *   - `autoApprovePermissions`: arms strIDEterm to answer Claude Code's
 *     permission prompts with `allow` on the DESKTOP, unattended. Same threat
 *     shape as `autoTunnel` — a quiet, persistent flip whose consequences land
 *     somewhere the remote caller cannot see — except worse in kind: what it
 *     buys an attacker is every future `Bash` and `Write` the agent proposes,
 *     approved with nobody watching. Turning this on must always be a
 *     deliberate act at the machine that will execute the result. Reading the
 *     resulting trail (GET /api/approvals/audit-log) stays allowed.
 */
export const REMOTE_BLOCKED_NOTIFICATION_FIELDS: ReadonlyArray<string> = ["autoApprovePermissions"];

export const REMOTE_BLOCKED_TOP_LEVEL_FIELDS: ReadonlyArray<string> = [
  "ssh",
  "externalPathOpener",
  "externalEditor",
  "terminalFontSizeLocal",
  // Whether usage is checked and recorded on this machine is the desktop user's choice, not a remote viewer's.
  "agentUsage",
  // `isolateNewWorkspaces` is the default of the isolation switch: a remote client must never move it,
  // in either direction, because the consequences land on the desktop that runs the agents.
  "isolateNewWorkspaces",
  // `clipboardImagePasteDir` decides where the desktop main process
  // writes PNGs on Ctrl+V of a screenshot. A remote caller repointing
  // it (e.g. to `C:\\Users\\<me>\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\`)
  // turns a benign local action into arbitrary file writes at attacker-
  // controlled paths on the next paste. Per invariant S1 (any user-
  // configurable filesystem path that the desktop later writes to
  // belongs in the remote blocklist), this entry is mandatory.
  "clipboardImagePasteDir",
];

/**
 * `settings.integrations.mobile` (plan §10.5): "Remote HTTP klient nesmí
 * měnit mobile credentials, pairing ani device settings." Unlike
 * `remoteAccess` (blocked per-field, since most of its fields ARE safe to
 * let a remote client change — see REMOTE_BLOCKED_REMOTE_ACCESS_FIELDS), the
 * ENTIRE `integrations.mobile` subtree is dropped wholesale: its only
 * fields are the enabled flag and the full paired-device list (capability +
 * profile allowlists, revocation status) — desktop-owned pairing state with
 * no safe partial-write subset, same reasoning as `externalPathOpener`
 * above. Sibling integrations (`integrations.telegram`, `.azureDevops`,
 * `.github`) are untouched — only `mobile` is blocked.
 */
function sanitizeIntegrationsMobileFromRemote(settings: Record<string, unknown>): string[] {
  const integrations = settings.integrations as Record<string, unknown> | undefined;
  if (integrations && typeof integrations === "object" && "mobile" in integrations) {
    delete integrations.mobile;
    return ["integrations.mobile"];
  }
  return [];
}

/** Paired-desktop device keys, host addresses and the instance id are nobody else's business. */
function sanitizeIntegrationsPeersFromRemote(settings: Record<string, unknown>): string[] {
  const integrations = settings.integrations as Record<string, unknown> | undefined;
  if (integrations && typeof integrations === "object" && "peers" in integrations) {
    delete integrations.peers;
    return ["integrations.peers"];
  }
  return [];
}

/** Jira credentials/settings stay desktop-only; profile-scoped Jira read routes are registered separately below. */
function sanitizeJiraFromRemote(settings: Record<string, unknown>): string[] {
  const integrations = settings.integrations as Record<string, unknown> | undefined;
  if (!integrations || typeof integrations !== "object" || !("jira" in integrations)) return [];
  delete integrations.jira;
  return ["integrations.jira"];
}

/** Registry connections point the host's gateway at private package hosts: desktop-only, like Jira's. */
function sanitizeRegistryFromRemote(settings: Record<string, unknown>): string[] {
  const integrations = settings.integrations as Record<string, unknown> | undefined;
  if (!integrations || typeof integrations !== "object" || !("registry" in integrations)) return [];
  delete integrations.registry;
  return ["integrations.registry"];
}

/**
 * Review-provider connections decide where a stored token is sent (`hostUrl`, `orgUrl`, `sshHost`) and which secret
 * it is (`tokenRef`). A remote viewer (browser, phone, paired desktop) changes connections only through the dedicated
 * save-connection handlers, which refuse to reuse a stored token for another host; a settings write must not be a
 * way round them. The runtime keeps the stored `connections` when the key is absent.
 */
const REMOTE_BLOCKED_PROVIDER_CONNECTION_INTEGRATIONS = ["github", "azureDevops", "gitlab", "gitea"] as const;

function sanitizeProviderConnectionsFromRemote(settings: Record<string, unknown>): string[] {
  const integrations = settings.integrations as Record<string, unknown> | undefined;
  if (!integrations || typeof integrations !== "object") return [];
  const removed: string[] = [];
  for (const key of REMOTE_BLOCKED_PROVIDER_CONNECTION_INTEGRATIONS) {
    const provider = integrations[key] as Record<string, unknown> | undefined;
    if (provider && typeof provider === "object" && "connections" in provider) {
      delete provider.connections;
      removed.push(`integrations.${key}.connections`);
    }
  }
  return removed;
}

/**
 * Apply the same blocklist `/api/settings/update` enforces. Exported for
 * tests; mutates `settings` in place to drop both the blocked top-level keys
 * and the blocked `remoteAccess` keys, and returns the names of fields that
 * were actually present so the caller can audit-log the drop.
 */
export function sanitizeSettingsFromRemote(settings: Record<string, unknown>): string[] {
  const removed: string[] = [];
  // Top-level subtrees first — these are dropped wholesale.
  for (const key of REMOTE_BLOCKED_TOP_LEVEL_FIELDS) {
    if (key in settings) {
      delete settings[key];
      removed.push(key);
    }
  }
  // Per-field drop inside `remoteAccess` (preserves non-blocked siblings).
  const remoteAccess = settings.remoteAccess as Record<string, unknown> | undefined;
  if (remoteAccess && typeof remoteAccess === "object") {
    for (const key of REMOTE_BLOCKED_REMOTE_ACCESS_FIELDS) {
      if (key in remoteAccess) {
        delete remoteAccess[key];
        removed.push(key);
      }
    }
  }
  // Per-field drop inside `notifications` — its siblings are ordinary
  // remote-tunable preferences and must survive.
  const notifications = settings.notifications as Record<string, unknown> | undefined;
  if (notifications && typeof notifications === "object") {
    for (const key of REMOTE_BLOCKED_NOTIFICATION_FIELDS) {
      if (key in notifications) {
        delete notifications[key];
        removed.push(key);
      }
    }
  }
  removed.push(...sanitizeIntegrationsMobileFromRemote(settings));
  removed.push(...sanitizeIntegrationsPeersFromRemote(settings));
  removed.push(...sanitizeJiraFromRemote(settings));
  removed.push(...sanitizeRegistryFromRemote(settings));
  removed.push(...sanitizeProviderConnectionsFromRemote(settings));
  return removed;
}

/**
 * Strip server-side secrets that a remote browser must never see in JSON
 * responses or `state:updated` broadcasts. Today that's only the master
 * access token — every other remote-only secret either rides outside the
 * payload (Set-Cookie session id) or is intentionally part of the share-URL
 * UX (`payload.remoteAccess.urls[*]` still embeds `?token=…`, accepted by
 * SEC-004 as the cost of a working "Copy share URL" button).
 *
 * This is defense in depth: the desktop Electron renderer reads state via
 * IPC, not /api/state, so stripping for the HTTP/WS path doesn't break any
 * local UI. A remote browser that wants to hand off the share URL still has
 * `payload.remoteAccess.urls`; UIs that surface the bare token (e.g.
 * "Token: <value>" in a settings panel) will now see an empty string when
 * loaded over remote, which is the desired outcome.
 *
 * Returns the input unchanged when it doesn't look like a runtime payload —
 * safe to wrap every JSON response, including `{ ok: true }` and error
 * envelopes.
 */
export interface StripSecretsOptions {
  /**
   * Also blank `payload.remoteAccess.urls[*]` — the share URLs that embed
   * `?token=<master>`.
   *
   * Set for managed relay responses and device-bound mobile sessions. Desktop
   * browser sessions retain share URLs so the ordinary QR/share flow keeps
   * working:
   *
   *  - On the user's own LAN listener or their own Cloudflare tunnel the share
   *    URL travels desktop → the owner's own browser, and "Copy share URL" is
   *    a real hand-off affordance there.
   *  - Over the managed relay the same response crosses a hosted Worker that
   *    TERMINATES TLS and forwards decrypted frames (there is no end-to-end
   *    layer on the relay viewer path — see mobile-relay-connector.ts, which
   *    passes bodies and cookies through in the clear by design). R1's premise
   *    does not hold there: the token would be handed to the relay operator,
   *    and unlike a relay session cookie it is long-lived, survives the
   *    session, unlocks the whole remote API over the LAN independently of the
   *    relay, and would appear in any relay-side request logging.
   *
   * Nothing is lost by blanking it: a phone reaches this desktop through the
   * relay origin or a WebView ticket, never through a LAN share URL, so the
   * field has no consumer on this transport.
   */
  stripShareUrls?: boolean;
}

export function stripSecretsForRemote(body: unknown, opts: StripSecretsOptions = {}): unknown {
  if (!body || typeof body !== "object") return body;
  const payload = body as Record<string, unknown>;
  // A top-level state payload (a getPayload() result) — strip its master token.
  if (payload.appState) return stripStateSecrets(payload, opts);
  // A result envelope that WRAPS a state payload under `.payload` (git/docker
  // ops, verification results: `{ ok, payload: <full state> }`). Top-level-only
  // stripping missed these — a v1 nested mutation response could ship the master
  // token in `payload.appState.settings.remoteAccess.token`. Strip the nested
  // state too, leaving the envelope's small fields intact.
  const nested = payload.payload;
  if (nested && typeof nested === "object" && (nested as Record<string, unknown>).appState) {
    return { ...payload, payload: stripStateSecrets(nested as Record<string, unknown>, opts) };
  }
  return body;
}

/** Both strips, in one place, so the two payload shapes above stay one line each. */
function stripStateSecrets(state: Record<string, unknown>, opts: StripSecretsOptions): Record<string, unknown> {
  const appState = state.appState as Record<string, unknown> | undefined;
  const settings = appState?.settings as Record<string, unknown> | undefined;
  const integrations = settings?.integrations as Record<string, unknown> | undefined;
  const withoutMobile =
    integrations && (Object.hasOwn(integrations, "mobile") || Object.hasOwn(integrations, "peers"))
      ? {
          ...state,
          appState: {
            ...appState,
            settings: {
              ...settings,
              integrations: Object.fromEntries(
                Object.entries(integrations).filter(([key]) => key !== "mobile" && key !== "peers"),
              ),
            },
          },
        }
      : state;
  // Copies into this machine's workspaces are the desktop windows' business: their errors can name a host's LAN address.
  const withoutCopies = Object.hasOwn(withoutMobile, "peerAttachmentCopies")
    ? { ...withoutMobile, peerAttachmentCopies: { running: [], lastResults: [] } }
    : withoutMobile;
  return stripShareUrls(stripStateToken(withoutCopies), opts);
}

/**
 * Blank the token-bearing share URLs in one state-payload object.
 *
 * Deliberately a SEPARATE pass from `stripStateToken` rather than a branch
 * inside it: the token lives at `appState.settings.remoteAccess.token` and the
 * URLs at the payload-level `remoteAccess.urls` (the runtime's `setRemoteInfo`
 * spread, not the settings subtree). `stripStateToken` returns early when a
 * payload carries no `settings.remoteAccess`, which would otherwise skip the
 * URLs on exactly the payload shape that still has them.
 */
function stripShareUrls(state: Record<string, unknown>, opts: StripSecretsOptions): Record<string, unknown> {
  if (!opts.stripShareUrls) return state;
  const remoteAccess = state.remoteAccess as Record<string, unknown> | undefined;
  if (!remoteAccess || typeof remoteAccess !== "object") return state;
  if (!Array.isArray(remoteAccess.urls) || remoteAccess.urls.length === 0) return state;
  return { ...state, remoteAccess: { ...remoteAccess, urls: [] } };
}

/** Zero the master remote-access token in one state-payload object. Returns the
 *  input unchanged when it carries no `settings.remoteAccess` object. */
function stripStateToken(state: Record<string, unknown>): Record<string, unknown> {
  const appState = state.appState as Record<string, unknown> | undefined;
  const settings = appState?.settings as Record<string, unknown> | undefined;
  const remoteAccess = settings?.remoteAccess as Record<string, unknown> | undefined;
  if (!remoteAccess || typeof remoteAccess !== "object") return state;
  return {
    ...state,
    appState: {
      ...appState,
      settings: {
        ...settings,
        remoteAccess: { ...remoteAccess, token: "" },
      },
    },
  };
}
