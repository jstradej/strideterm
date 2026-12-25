/// <reference types="node" />
import { EventEmitter } from "node:events";
import os from "node:os";
import { promises as fsp, existsSync, readdirSync, unlinkSync } from "node:fs";
import crypto from "node:crypto";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { TerminalSize } from "../shared/ipc-bridge.js";
import pty from "node-pty";
import type { IPty } from "node-pty";
import { Effect, Exit, Scope } from "effect";
import { createSessionId, parseSessionId } from "./default-state.js";
import type { AppState, WorkspaceState, PanelState } from "../shared/types/state.js";
import { APP_CONFIG } from "../../config/app-config.js";
import { getLogger } from "./logger.js";
import { usableSshAuth } from "./ssh/ssh-secret-refs.js";
import { waitForPtyExits } from "./pty-exit-wait.js";
import { runEffect } from "./effect/runtime.js";
import { PtySpawnError } from "./effect/errors/session-errors.js";
import { tryDirectShellSpawn } from "./direct-shell-spawn.js";
import { applyShellIntegrationLaunch } from "./shell-integration-launch.js";
import type { SshManager } from "./ssh/ssh-manager.js";
import { resolveSshLaunchVia } from "../shared/ssh-connection.js";
import { parseAgentCommand } from "../shared/agent-ssh.js";
import { isSandboxedPanel } from "../shared/sandbox-eligibility.js";
import { normalizeRemoteCwd, remoteStartupCommand } from "../shared/ssh-remote-cwd.js";
import { buildSshTmuxAttachCommand, normalizeSshTmuxTarget } from "../shared/ssh-tmux.js";
import { DISTRIBUTION_LAUNCHER_ENV } from "../shared/app-distribution.js";
import { INTERNAL_MCP_ENV_PREFIX } from "../shared/internal-mcp.js";
import { REVIEW_GIT_ENV_PREFIX } from "../shared/review-git-env.js";
import { detectWslDistros } from "./ssh/ssh-wsl.js";
import { resolveLoginShell } from "./fix-path.js";

const log = getLogger("session-mgr");

/**
 * Resolves the directory containing shell-integration rc scripts. These
 * scripts are sourced by the user's shell (bash/zsh/pwsh) inside the PTY,
 * so the path **must** point to a real on-disk file — paths inside
 * `app.asar/` cannot be sourced (the shell can't read into asar archives
 * and bails with "not a directory").
 *
 * Resolution order:
 *  1. `STRIDETERM_RESOURCES_DIR` env var (set by main.ts; in packaged apps
 *     this is `process.resourcesPath`, where extraResources land).
 *  2. Walk up from this module to the nearest dir that has both
 *     `package.json` and `config/shell-integration/`. Works for TS source,
 *     compiled `dist-electron/`, and tests run from anywhere in the tree.
 *  3. Last-resort static fallback.
 */
function getShellIntegrationDir(): string {
  if (process.env.STRIDETERM_RESOURCES_DIR) {
    return path.join(process.env.STRIDETERM_RESOURCES_DIR, "config", "shell-integration");
  }
  let dir = path.dirname(fileURLToPath(import.meta.url));
  while (dir !== path.dirname(dir)) {
    const candidate = path.join(dir, "config", "shell-integration");
    if (existsSync(candidate)) return candidate;
    dir = path.dirname(dir);
  }
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../config/shell-integration");
}

// ------ Internal types -------

type SessionStatus = "running" | "exited" | "idle";

interface SessionBase {
  cell?: TerminalSize["cell"];
  id: string;
  workspaceId: string;
  panelId: string;
  title: string;
  command: string;
  cols: number;
  rows: number;
  status: SessionStatus;
}

interface PtySession extends SessionBase {
  kind?: string;
  processHandle: IPty | null;
  cleanupFn?: () => Promise<void>;
  wslDistro?: string | null;
  sshHostId?: string;
  intentionalExit?: boolean;
  /** Launched inside the sandbox. Fixed at spawn: turning isolation on later does not change a running process. */
  sandboxed?: boolean;
  /** The tab's command is typed into a shell, which takes the terminal back when the program ends. */
  commandTypedIntoShell?: boolean;
  /** Revokes this process's sandbox once, including when its exit arrives after a restart. */
  releaseSandbox?: () => void;
}

interface SshSession extends SessionBase {
  kind: "ssh";
  processHandle: null;
  sshHostId: string | null;
  sshInline: boolean;
  // Teardown intent belongs to this session object so it cannot leak into a
  // later reconnect under the same id.
  intentionalExit?: boolean;
}

type RuntimeSession = PtySession | SshSession;

interface SessionEnvContext {
  state: AppState;
  workspace: WorkspaceState;
  panel: PanelState;
  sessionId: string;
}

interface SessionLaunchOverride {
  file?: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  command?: string;
  skipCommandInjection?: boolean;
}

/**
 * Runs a tab's process inside the sandbox. `prepare` proves the sandbox can start (a throw fails the
 * tab visibly — it is never started unisolated) and says whether this tab is sandboxed at all; `wrap`
 * turns the process the manager was about to spawn into the sandbox's; `release` cleans up a failed, stopped or exited launch.
 */
export interface SessionSandboxHooks {
  prepare(ctx: SessionEnvContext): Promise<boolean>;
  wrap(
    ctx: SessionEnvContext & {
      launcher: { file: string; args: string[] };
      cwd: string;
      env: Record<string, string>;
    },
  ): { file: string; args: string[]; env: Record<string, string>; cwd: string };
  release(sessionId: string): void;
}

interface SessionManagerOpts {
  getSessionEnv?: ((ctx: SessionEnvContext) => Record<string, string>) | null;
  getSessionLaunch?: ((ctx: SessionEnvContext) => SessionLaunchOverride | null) | null;
  sandbox?: SessionSandboxHooks | null;
  isBracketedPasteEnabled?: ((sessionId: string) => boolean) | null;
  sshManager?: SshManager | null;
  spawnPty?: typeof pty.spawn;
  /** The user's login shell for `viaLoginShell`; null starts programs directly. */
  loginShell?: (() => string) | null;
  /** The app's data directory; managed SSH keys for system ssh are written under it. */
  dataDir?: string;
}

function prepareBracketedPaste(text: string): string {
  // Keep prompt line breaks as paste content and prevent user text from closing
  // the outer bracketed-paste frame or injecting terminal control sequences.
  const content = text
    .replace(/\r\n?/g, "\n")
    .replace(/\u001b/g, "␛")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .replace(/\n/g, "\r");
  return `\u001b[200~${content}\u001b[201~`;
}

export type SshTestPtySpawn = typeof pty.spawn;

// Loosely-typed host record from ssh-manager (not exported from that module)
interface HostRecord {
  id: string;
  host: string;
  name?: string;
  port?: number;
  username?: string;
  jump?: string[];
  auth?: {
    methods?: string[];
    keyRef?: string;
    agent?: string | null;
    [key: string]: unknown;
  };
  advanced?: {
    command?: string;
    launchVia?: string;
    portOverride?: boolean;
    keepaliveIntervalMs?: number | null;
    keepaliveCountMax?: number | null;
    compression?: boolean | null;
    agentForward?: boolean;
    sshPath?: string;
    env?: Record<string, string> | null;
    wsl?: {
      distro?: string | null;
      user?: string | null;
      exec?: string;
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    [key: string]: any;
  };
  hostKeyPolicy?: string;
}

export interface SessionStartOptions {
  /** One connect with the account password instead of keys; the saved host is not changed. */
  sshPasswordSignIn?: boolean;
  /**
   * An isolated Claude tab runs `claude auth login` once instead of the agent, inside the same sandbox, so the
   * isolated Claude gets a sign-in of its own. The user signs in themselves; the tab's command is not changed.
   */
  agentSignIn?: boolean;
}

const AGENT_SIGN_IN_REFUSED = "Signing in to Claude here is only for an isolated Claude tab on macOS.";

/**
 * macOS only: there the isolated Claude keeps a sign-in of its own (`ownLogin`). On Linux and WSL it shares the host's
 * sign-in file, and a sign-in inside the sandbox would be carried back over the host's login.
 */
function agentSignInAllowed(
  sandbox: SessionSandboxHooks | null | undefined,
  workspace: WorkspaceState | null | undefined,
  panel: PanelState | null | undefined,
): boolean {
  return (
    process.platform === "darwin" &&
    Boolean(sandbox) &&
    Boolean(panel) &&
    isSandboxedPanel(workspace, panel) &&
    claudeSignInCommand(panel!) !== null
  );
}

/** `claude auth login` for the tab's own Claude executable, typed into the isolated shell. */
function claudeSignInCommand(panel: PanelState): string | null {
  const parsed = parseAgentCommand(panel.command);
  if (parsed?.provider !== "claude") return null;
  const executable = /^[\w./~+-]+$/u.test(parsed.executable)
    ? parsed.executable
    : `'${parsed.executable.replace(/'/gu, `'\\''`)}'`;
  return `${executable} auth login`;
}

// The flag on `advanced` exists only on this per-launch copy, so the system-ssh args builder can see it.
function withPasswordSignIn(host: HostRecord): HostRecord {
  return {
    ...host,
    auth: {
      ...host.auth,
      methods: ["password", "keyboard-interactive"],
      keyRef: undefined,
      passphraseRef: undefined,
      certRef: undefined,
    },
    advanced: { ...host.advanced, passwordSignIn: true },
  };
}

// ------ Helper functions -------

function shellConfig(): { file: string; args: string[] } {
  if (process.platform === "win32") {
    return {
      file: process.env.COMSPEC || APP_CONFIG.session.windowsShellFile,
      args: process.env.COMSPEC ? [] : [...APP_CONFIG.session.windowsShellArgs],
    };
  }

  return {
    file: process.env.SHELL || APP_CONFIG.session.posixShellFile,
    args: [...APP_CONFIG.session.posixShellArgs],
  };
}

// Shells whose `-c` takes `$0 "$@"` after the script and that accept `-i -l`.
const POSIX_LOGIN_SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "mksh"]);
// Programs that ARE shells: a tab launching one gets it directly, never inside another shell.
const SHELL_PROGRAMS = new Set([
  ...POSIX_LOGIN_SHELLS,
  "fish",
  "tcsh",
  "csh",
  "nu",
  "xonsh",
  "elvish",
  "pwsh",
  "powershell",
  "cmd",
  "wsl",
]);

/**
 * Starts a tab's program the way a terminal does: through the user's login
 * shell, so it gets the PATH (and the rest of the environment) the user's
 * rc files set up at the moment the tab opens — not the PATH strIDEterm read
 * once at startup, which is the reduced GUI PATH when that read failed — and a
 * missing program is reported by the shell itself (`command not found`, exit
 * 127). `exec` replaces the shell, so the PTY's process IS the program
 * (signals, resize, exit code). The program and its arguments are passed as
 * `$0` and `"$@"`, never inside the script text, so nothing in them is parsed
 * by the shell. Null on Windows, and for a login shell that is not
 * POSIX-compatible (fish, nu, …: those keep the direct start).
 */
export function viaLoginShell(
  launcher: { file: string; args: string[] },
  loginShell: string,
  platform: NodeJS.Platform = process.platform,
): { file: string; args: string[] } | null {
  if (platform === "win32" || !loginShell || !path.isAbsolute(loginShell)) return null;
  if (!POSIX_LOGIN_SHELLS.has(shellBasename(loginShell))) return null;
  if (!launcher.file || SHELL_PROGRAMS.has(shellBasename(launcher.file))) return null;
  return { file: loginShell, args: ["-ilc", 'exec "$0" "$@"', launcher.file, ...launcher.args] };
}

function shellBasename(filePath: string): string {
  return path
    .basename(filePath || "")
    .toLowerCase()
    .replace(/\.exe$/, "");
}

/** Whether a shell is the program that has this terminal now. Undefined on Windows, where the PTY does not say. */
export function shellInForeground(
  pty: Pick<IPty, "process"> | null | undefined,
  platform: NodeJS.Platform = process.platform,
): boolean | undefined {
  if (platform === "win32" || !pty?.process) return undefined;
  // A login shell names itself with a leading dash.
  return SHELL_PROGRAMS.has(shellBasename(pty.process).replace(/^-/u, ""));
}

function isHookSessionIdentityKey(key: string): boolean {
  const candidate = process.platform === "win32" ? key.toUpperCase() : key;
  return candidate === "STRIDETERM_NOTIFY_URL" || candidate.startsWith("STRIDETERM_SESSION_");
}

function withoutSessionIdentity(env: Record<string, string | undefined> | null | undefined): Record<string, string> {
  if (!env) return {};
  return Object.fromEntries(
    Object.entries(env).filter(([key, value]) => !isHookSessionIdentityKey(key) && value !== undefined),
  ) as Record<string, string>;
}

/**
 * Build environment variables that auto-source shell integration scripts.
 * Returns an object of env vars to merge, or {} if integration is disabled
 * or the shell type is not recognized.
 */
export function shellIntegrationEnv(
  launcherFile: string,
  enabled = true,
  currentEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  if (!enabled) {
    return {};
  }
  const base = shellBasename(launcherFile);

  if (base === "bash" || base === "sh") {
    const scriptPath = path.join(getShellIntegrationDir(), "bash.sh");
    return {
      STRIDETERM_SHELL_INTEGRATION: "1",
      BASH_ENV: scriptPath,
      // Preserve existing PROMPT_COMMAND while injecting our integration source.
      PROMPT_COMMAND: `source "${scriptPath}"` + (currentEnv.PROMPT_COMMAND ? `; ${currentEnv.PROMPT_COMMAND}` : ""),
    };
  }

  if (base === "zsh") {
    const scriptPath = path.join(getShellIntegrationDir(), "zsh.sh");
    return {
      STRIDETERM_SHELL_INTEGRATION: "1",
      STRIDETERM_SHELL_INTEGRATION_SCRIPT: scriptPath,
      ...(currentEnv.ZDOTDIR ? { __STRIDETERM_ORIGINAL_ZDOTDIR: currentEnv.ZDOTDIR } : {}),
    };
  }

  if (base === "pwsh" || base === "powershell") {
    const scriptPath = path.join(getShellIntegrationDir(), "pwsh.ps1");
    return {
      STRIDETERM_SHELL_INTEGRATION: "1",
      STRIDETERM_SHELL_INTEGRATION_SCRIPT: scriptPath,
    };
  }

  return {};
}

function findWorkspace(state: AppState, workspaceId: string): WorkspaceState | null {
  const workspaces = state.workspaces || state.projects || [];
  return workspaces.find((workspace) => workspace.id === workspaceId) ?? null;
}

function findPanel(workspace: WorkspaceState | null, panelId: string): PanelState | null {
  return workspace?.panels.find((panel) => panel.id === panelId) ?? null;
}

function isBrowserPanel(panel: PanelState | null): boolean {
  return panel != null && /^https?:\/\//i.test(panel.command || "");
}

type SshSettings = Partial<AppState["settings"]["ssh"]>;

interface BuildSshArgsOpts {
  distro?: string | null;
  wslUser?: string | null;
  sshManager?: SshManager | null;
  probeMarker?: string;
  terminalCommand?: string;
  nonInteractiveCommand?: string;
  dataDir?: string;
}

interface BuildSshArgsResult {
  args: string[];
  cleanupFn: () => Promise<void>;
}

// Not the OS temp directory: the agent sandbox may read that one, but not the app's data directory.
function sshKeyDir(dataDir: string): string {
  return path.join(dataDir, "ssh-keys");
}

// A crash leaves a decrypted key behind, and nothing else ever cleans this folder.
function removeLeftoverSshKeys(dataDir: string): void {
  try {
    for (const name of readdirSync(sshKeyDir(dataDir))) {
      if (!/^strideterm-ssh-[0-9a-f]{16}$/.test(name)) continue;
      try {
        unlinkSync(path.join(sshKeyDir(dataDir), name));
      } catch {
        // best effort
      }
    }
  } catch {
    // no folder yet
  }
}

// Acquires a temporary SSH private-key file and releases (deletes) it when
// the enclosing Effect Scope closes.  The returned object has the filesystem
// path (for passing to ssh -i) and a POSIX alias when writing into WSL UNC.
function acquireSshKeyFile(privKey: string, distro: string | null, wslUser?: string | null, dataDir?: string) {
  const randomId = crypto.randomBytes(8).toString("hex");
  if (distro) {
    const posixPath = `/tmp/strideterm-ssh-${randomId}`;
    return Effect.acquireRelease(
      Effect.promise(async () => {
        try {
          await runWslCommand(
            distro,
            ["sh", "-c", `umask 077; set -C; cat > '${posixPath}' && chmod 600 '${posixPath}'`],
            privKey,
            wslUser,
          );
          return { posixPath };
        } catch (err) {
          await runWslCommand(distro, ["rm", "-f", posixPath], undefined, wslUser).catch(() => {});
          throw err;
        }
      }),
      ({ posixPath: p }) =>
        Effect.promise(() => runWslCommand(distro, ["rm", "-f", p], undefined, wslUser).catch(() => {})),
    );
  }
  if (!dataDir) throw new Error("No data directory is available for the temporary SSH key");
  const keyDir = sshKeyDir(dataDir);
  const tmpPath = path.join(keyDir, `strideterm-ssh-${randomId}`);
  return Effect.acquireRelease(
    Effect.promise(async () => {
      let created = false;
      try {
        await fsp.mkdir(keyDir, { recursive: true, mode: 0o700 });
        if (process.platform !== "win32") await fsp.chmod(keyDir, 0o700);
        const handle = await fsp.open(tmpPath, "wx", 0o600);
        created = true;
        await handle.close();
        if (process.platform === "win32") {
          // System32 by path: a PATH with Git's usr/bin first resolves `whoami.exe` to GNU whoami.
          const system32 = path.join(process.env.SystemRoot || "C:\\Windows", "System32");
          const { stdout } = await promisify(execFile)(
            path.join(system32, "whoami.exe"),
            ["/user", "/fo", "csv", "/nh"],
            {
              windowsHide: true,
              timeout: 5000,
            },
          );
          const sid = stdout.match(/"(S-1-[0-9-]+)"/)?.[1];
          if (!sid)
            throw new Error("Could not determine the current Windows account SID to secure the temporary SSH key");
          await promisify(execFile)(
            path.join(system32, "icacls.exe"),
            [tmpPath, "/inheritance:r", "/grant:r", `*${sid}:(F)`],
            {
              windowsHide: true,
              timeout: 5000,
            },
          );
        } else {
          await fsp.chmod(tmpPath, 0o600);
        }
        await fsp.writeFile(tmpPath, privKey, { encoding: "utf8" });
        return { tmpPath, posixPath: tmpPath };
      } catch (err) {
        if (created) await fsp.unlink(tmpPath).catch(() => {});
        throw err;
      }
    }),
    ({ tmpPath: p }) => Effect.promise(() => fsp.unlink(p).catch(() => {})),
  );
}

function runWslCommand(distro: string, args: string[], input?: string, user?: string | null): Promise<void> {
  return new Promise((resolve, reject) => {
    const childArgs = ["-d", distro];
    if (user) childArgs.push("-u", user);
    childArgs.push("--exec", ...args);
    const child = spawn("wsl.exe", childArgs, { windowsHide: true, stdio: ["pipe", "ignore", "pipe"] });
    let stderr = "";
    const timer = setTimeout(() => child.kill(), 8000);
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (part: string) => {
      stderr = (stderr + part).slice(-4000);
    });
    child.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      code === 0 ? resolve() : reject(new Error(stderr.trim() || `wsl.exe exited with ${code}`));
    });
    child.stdin.once("error", (err) => {
      clearTimeout(timer);
      child.kill();
      reject(err);
    });
    if (input !== undefined) child.stdin.end(input, "utf8");
    else child.stdin.end();
  });
}

async function buildSystemSshArgs(
  host: HostRecord,
  credentialStore: SshManager["credentialStore"],
  {
    distro = null,
    wslUser = null,
    sshManager = null,
    probeMarker,
    terminalCommand,
    nonInteractiveCommand,
    dataDir,
  }: BuildSshArgsOpts = {},
): Promise<BuildSshArgsResult> {
  host = { ...host, auth: usableSshAuth(host.auth) };
  const args: string[] = [];
  if (terminalCommand || nonInteractiveCommand) {
    // These invocations own their remote command and need a foreground session.
    args.push(
      "-o",
      "IgnoreUnknown=SessionType,StdinNull,ForkAfterAuthentication",
      "-o",
      "SessionType=default",
      "-o",
      terminalCommand ? "StdinNull=no" : "StdinNull=yes",
      "-o",
      "ForkAfterAuthentication=no",
      "-o",
      "RemoteCommand=none",
    );
  }
  if (terminalCommand) args.push("-tt");
  if (nonInteractiveCommand) {
    args.push(
      "-n",
      "-T",
      "-o",
      "BatchMode=yes",
      "-o",
      "StrictHostKeyChecking=yes",
      "-o",
      "PermitLocalCommand=no",
      "-o",
      "ClearAllForwardings=yes",
      "-o",
      "ControlPath=none",
      "-o",
      "ForwardAgent=no",
    );
  }
  if (host.port && host.advanced?.portOverride !== false) args.push("-p", String(host.port));
  if (host.username) args.push("-l", host.username);
  if (host.advanced?.keepaliveIntervalMs != null) {
    args.push("-o", `ServerAliveInterval=${Math.max(0, Math.floor(host.advanced.keepaliveIntervalMs / 1000))}`);
  }
  if (host.advanced?.keepaliveCountMax != null) {
    args.push("-o", `ServerAliveCountMax=${host.advanced.keepaliveCountMax}`);
  }
  if (host.advanced?.compression === false) args.push("-o", "Compression=no");
  else if (host.advanced?.compression === true) args.push("-C");
  if (host.advanced?.agentForward === true && !nonInteractiveCommand) args.push("-A");
  if (host.advanced?.passwordSignIn === true) {
    args.push("-o", "PubkeyAuthentication=no", "-o", "PreferredAuthentications=keyboard-interactive,password");
  }
  // System OpenSSH owns its agent configuration. The app's agentPath is a
  // Built-in ssh2 setting and may point at a Windows socket unavailable to WSL.

  if (!nonInteractiveCommand && host.hostKeyPolicy === "strict") {
    args.push("-o", "StrictHostKeyChecking=yes");
  } else if (!nonInteractiveCommand && host.hostKeyPolicy === "accept-new") {
    args.push("-o", "StrictHostKeyChecking=accept-new");
  }

  // ProxyJump chain — resolve jump host ids to `user@host:port` strings so
  // system ssh handles the chain itself. Only possible when we have a manager
  // to look up host entries; otherwise skip.
  if (Array.isArray(host.jump) && host.jump.length > 0 && !sshManager) {
    throw new Error("SSH jump hosts require the host book manager to resolve their aliases.");
  }
  if (sshManager && Array.isArray(host.jump) && host.jump.length > 0) {
    const chain: string[] = [];
    for (const jumpId of host.jump) {
      const j = sshManager.getHost(jumpId);
      if (!j) throw new Error(`SSH jump host was deleted or is unavailable: ${jumpId}`);
      const jumpHost = j.host.includes(":") && !j.host.startsWith("[") ? `[${j.host}]` : j.host;
      const port = j.port && j.advanced?.portOverride !== false ? `:${j.port}` : "";
      chain.push(`${j.username ? `${j.username}@` : ""}${jumpHost}${port}`);
    }
    if (chain.length) args.push("-J", chain.join(","));
  }

  if (probeMarker) {
    if (!/^STRIDETERM_SSH_TEST_[a-f0-9]{32}$/.test(probeMarker)) {
      throw new Error("Invalid SSH verification marker");
    }
    args.push(
      "-T",
      "-o",
      "IgnoreUnknown=SessionType,StdinNull,ForkAfterAuthentication",
      "-o",
      "SessionType=default",
      "-o",
      "StdinNull=no",
      "-o",
      "ForkAfterAuthentication=no",
      "-o",
      "BatchMode=no",
      "-o",
      "PermitLocalCommand=no",
      "-o",
      "ClearAllForwardings=yes",
      "-o",
      "ControlPath=none",
      "-o",
      `RemoteCommand=echo ${probeMarker}`,
    );
  }

  // SSH key temp file: use Effect.acquireRelease inside a long-lived Scope so
  // cleanup (unlink) runs both on PTY exit and on spawn failure.
  let cleanupFn: () => Promise<void> = async () => {};

  if (host.auth && host.auth.keyRef && (host.auth.methods || []).includes("publickey")) {
    const privKey = credentialStore.getSecret(host.auth.keyRef);
    if (!privKey)
      throw new Error(
        `The managed SSH key for ${host.name || host.host} is missing. Re-select or import a key before connecting.`,
      );
    if (privKey) {
      // Create a long-lived scope owned by the caller (ensureSystemSshSession /
      // ensureWslSshSession).  The scope is passed back so it can be closed
      // when the PTY exits or immediately when spawn fails.
      const scope = await runEffect(Scope.make());
      let keyFile: { posixPath: string };
      try {
        keyFile = await runEffect(
          acquireSshKeyFile(
            privKey,
            distro,
            wslUser || (host.advanced?.wsl?.user as string | null | undefined) || undefined,
            dataDir,
          ).pipe(Effect.provideService(Scope.Scope, scope)),
          (error) => error,
        );
      } catch (err) {
        await runEffect(Scope.close(scope, Exit.void)).catch(() => {});
        throw err;
      }
      cleanupFn = () => runEffect(Scope.close(scope, Exit.void));
      args.push("-i", keyFile.posixPath);
    }
  }

  // A remote command gets no terminal from ssh unless asked: without -t, interactive programs
  // (claude, tmux) fail. It must precede the destination.
  const remoteCommand = !probeMarker ? (terminalCommand ?? nonInteractiveCommand ?? host.advanced?.command) : undefined;
  if (remoteCommand && !terminalCommand && !nonInteractiveCommand) args.push("-t");
  args.push("--", host.host);
  if (remoteCommand) args.push(remoteCommand);

  return { args, cleanupFn };
}

function systemSshExecutable(host: HostRecord, settings?: SshSettings): string {
  // node-pty resolves a relative name literally, without checking PATHEXT.
  return (
    host.advanced?.sshPath ||
    settings?.systemSshPath ||
    APP_CONFIG.ssh.systemSshPath ||
    (process.platform === "win32" ? "ssh.exe" : "ssh")
  );
}

async function resolveWslSshLaunch(host: HostRecord, settings?: SshSettings) {
  if (process.platform !== "win32") return null;
  const caps = await detectWslDistros();
  const distro =
    host.advanced?.wsl?.distro || settings?.wslDefaultDistro || APP_CONFIG.ssh.wslDefaultDistro || caps?.default;
  if (!caps?.installed || !distro) return null;
  const wslUser = host.advanced?.wsl?.user;
  const innerExec = host.advanced?.wsl?.exec || settings?.wslSshExec || APP_CONFIG.ssh.wslSshExec || "ssh";
  return { distro, wslUser, prefix: ["-d", distro, ...(wslUser ? ["-u", wslUser] : []), "--", innerExec] };
}

export async function prepareSystemSshProbe(
  host: HostRecord,
  sshManager: SshManager,
  settings: SshSettings | undefined,
  command: string,
  mode: "system-ssh" | "wsl",
  dataDir?: string,
): Promise<BuildSshArgsResult & { file: string; env: Record<string, string> }> {
  const env = withoutSessionIdentity(process.env);
  if (mode === "wsl") {
    const launch = await resolveWslSshLaunch(host, settings);
    if (!launch) throw new Error("No usable WSL distribution is available for SSH");
    const { args, cleanupFn } = await buildSystemSshArgs(host, sshManager.credentialStore, {
      distro: launch.distro,
      wslUser: launch.wslUser,
      sshManager,
      nonInteractiveCommand: command,
    });
    return {
      file: "wsl.exe",
      args: [...launch.prefix, ...args],
      env: {
        ...env,
        WSL_UTF8: "1",
        SSH_ASKPASS_REQUIRE: "never",
        WSLENV: [env.WSLENV, "SSH_ASKPASS_REQUIRE/u"].filter(Boolean).join(":"),
      },
      cleanupFn,
    };
  }
  const result = await buildSystemSshArgs(host, sshManager.credentialStore, {
    sshManager,
    nonInteractiveCommand: command,
    dataDir,
  });
  return {
    ...result,
    file: systemSshExecutable(host, settings),
    env: { ...env, ...withoutSessionIdentity(host.advanced?.env), SSH_ASKPASS_REQUIRE: "never" },
  };
}

// ------ SessionManager -------

/** Why an in-flight start was invalidated by a teardown that raced its connect. */
type StartCancelReason = "removed" | "disconnected";

/**
 * One generation of an in-flight session start. The cancel reason lives on the
 * record — NOT a shared per-id map — so when several generations of one id exist
 * transiently (an aborted connect being discarded while its reconnect is already
 * chained behind it), each carries its OWN teardown intent. A sibling
 * generation's discard can no longer consume a "removed"/"disconnected" reason
 * that a later teardown recorded against the CURRENT generation.
 *
 * `canceledReason` is consulted when the start resolves (see beginSessionStart):
 * - `"removed"` (panel/workspace deleted, syncWithState prune, shutdown): the
 *   pane is gone → emit terminal:removed so the runtime drops the replay AND the
 *   remote server unsubscribes the id.
 * - `"disconnected"` (removeSession / closeSession — "Disconnect SSH"): the
 *   panel STAYS → must NOT emit terminal:removed, or the remote server would
 *   unsubscribe the still-visible id and a reconnect would never stream.
 */
interface StartRecord {
  promise: Promise<RuntimeSession | null>;
  canceledReason: StartCancelReason | null;
}

export class SessionManager extends EventEmitter {
  #terminalWriteQueues = new Map<
    string,
    {
      session: RuntimeSession;
      pending: Array<{ data: string; submit: boolean; signal?: AbortSignal; pauseAfterMs?: number }>;
      timer: NodeJS.Timeout | null;
    }
  >();
  private pendingInitialSizes = new Map<string, TerminalSize>();
  /**
   * The size a renderer last reported for a running terminal. A session that starts before its own view has measured
   * itself (an agent tab started in the background) starts at this size instead of the 120x34 default: a TUI drawn
   * at the default and then resized to the real pane leaves stale lines and shifted text behind on ConPTY.
   */
  private lastReportedSize: { cols: number; rows: number } | null = null;
  sessions: Map<string, RuntimeSession>;
  startingSessions: Map<string, StartRecord>;
  /**
   * Session ids whose PTY spawn FAILED (surfaced as terminal:data + null, never
   * inserted into `sessions`). The runtime still records the failure message in
   * its replay store, so these ids must participate in syncWithState's
   * terminal:removed cleanup or their replay leaks once the panel is removed —
   * `sessions` alone would never know they existed.
   */
  failedSpawns: Set<string>;
  private temporarySessionIds = new Set<string>();
  getSessionEnv: ((ctx: SessionEnvContext) => Record<string, string>) | null;
  getSessionLaunch: ((ctx: SessionEnvContext) => SessionLaunchOverride | null) | null;
  isBracketedPasteEnabled: ((sessionId: string) => boolean) | null;
  sshManager: SshManager | null;
  spawnPty: typeof pty.spawn;
  sandbox: SessionSandboxHooks | null;
  loginShell: (() => string) | null;
  private dataDir: string | undefined;

  constructor({
    getSessionEnv = null,
    getSessionLaunch = null,
    sandbox = null,
    isBracketedPasteEnabled = null,
    sshManager = null,
    spawnPty = pty.spawn,
    loginShell = resolveLoginShell,
    dataDir,
  }: SessionManagerOpts = {}) {
    super();
    this.dataDir = dataDir;
    if (dataDir) removeLeftoverSshKeys(dataDir);
    this.sandbox = sandbox;
    this.sessions = new Map();
    this.startingSessions = new Map();
    this.failedSpawns = new Set();
    this.getSessionEnv = typeof getSessionEnv === "function" ? getSessionEnv : null;
    this.getSessionLaunch = typeof getSessionLaunch === "function" ? getSessionLaunch : null;
    this.isBracketedPasteEnabled = typeof isBracketedPasteEnabled === "function" ? isBracketedPasteEnabled : null;
    this.sshManager = sshManager || null;
    this.spawnPty = spawnPty;
    this.loginShell = loginShell;
  }

  async trackSessionStart(
    sessionId: string,
    start: (_shouldContinue: () => boolean) => Promise<RuntimeSession | null>,
  ): Promise<RuntimeSession | null> {
    const pending = this.startingSessions.get(sessionId);
    if (pending) {
      // A genuine reconnect coalescing into a LIVE (non-aborted) start: share it
      // so two concurrent activations don't open two connections for one id.
      if (pending.canceledReason !== "disconnected") {
        return pending.promise;
      }
      // The in-flight start was aborted by a Disconnect and is being torn down.
      // Do NOT coalesce into the dying connect (the panel would end up
      // disconnected despite the reconnect) and do NOT race a second concurrent
      // connect (for system-ssh / WSL, whose PTYs sshManager.stop() cannot
      // cancel, that would orphan a duplicate PTY and a stale start could later
      // overwrite the live session). Instead SERIALIZE: chain a fresh start after
      // the aborted one has fully settled and been discarded. This chained
      // generation gets its OWN record, so a teardown that lands during the wait
      // is recorded against IT (not consumed by the aborted start's discard —
      // the finding-2 fix). We wait on the aborted start's WRAPPED promise
      // (`pending.promise`), which only resolves after its discard runs.
      const record: StartRecord = {
        canceledReason: null,
        promise: undefined as unknown as Promise<RuntimeSession | null>,
      };
      record.promise = pending.promise
        .catch(() => null)
        .then(() => {
          // A newer teardown/reconnect replaced us in the map → let it own the id.
          if (this.startingSessions.get(sessionId) !== record) return null;
          // A teardown landed on the QUEUED reconnect while it waited for the
          // aborted start to settle → cancel it. Either reason means the user no
          // longer wants THIS reconnect: "removed" (panel/workspace gone) OR
          // "disconnected" (a second Disconnect on the queued reconnect). A
          // restart racing the queue also sets "disconnected" but chains its OWN
          // fresh start, which REPLACES us in the map — already caught above — so
          // reaching here with a non-null reason is always a cancellation, never a
          // live reconnect. Drop the record so a future reconnect is a brand-new
          // start rather than chaining behind this settled one.
          if (record.canceledReason !== null) {
            this.startingSessions.delete(sessionId);
            return null;
          }
          // No teardown landed (reason still null) → this IS the reconnect; start
          // fresh. beginSessionStart overwrites the record with the new generation.
          return this.beginSessionStart(sessionId, start);
        });
      this.startingSessions.set(sessionId, record);
      return record.promise;
    }

    // A brand-new start: there is no in-flight generation (concurrent starts are
    // coalesced above), so there is no prior cancel reason to worry about — each
    // reason lives on its own record, which is gone once its start settled.
    return this.beginSessionStart(sessionId, start);
  }

  private beginSessionStart(
    sessionId: string,
    start: (_shouldContinue: () => boolean) => Promise<RuntimeSession | null>,
  ): Promise<RuntimeSession | null> {
    const record: StartRecord = {
      canceledReason: null,
      promise: undefined as unknown as Promise<RuntimeSession | null>,
    };
    const started = start(() => record.canceledReason === null);
    record.promise = (async () => {
      try {
        const session = await started;
        // If a teardown landed while this connect was in flight, its reason is
        // recorded on THIS record (a sibling generation's discard can't consume
        // it). The resolved start just re-registered state cleanup already
        // removed (an orphan session, or failedSpawns + error replay) — undo it
        // rather than leak a session/replay for a pane that is gone or was
        // disconnected.
        if (record.canceledReason) {
          this.discardCanceledStart(sessionId, session, record.canceledReason);
          return null;
        }
        return session;
      } finally {
        if (this.startingSessions.get(sessionId) === record) {
          this.startingSessions.delete(sessionId);
        }
      }
    })();
    this.startingSessions.set(sessionId, record);
    return record.promise;
  }

  /**
   * Tear down a session/replay that a start produced after a teardown landed.
   * Always stops any live process/connection and drops the session. Replay and
   * subscription cleanup depends on `reason` (see the StartRecord docs). The
   * reason is owned by the resolving start's own record, so nothing to clear
   * here — a chained successor keeps its own, independent record.
   */
  private discardCanceledStart(sessionId: string, session: RuntimeSession | null, reason: StartCancelReason): void {
    this.cancelTerminalWrites(sessionId);
    const live = this.sessions.get(sessionId);
    // Teardown already handled a start that published its session before it returned.
    if (session && live !== session) return;
    if (live) {
      if (live.kind === "ssh") {
        // Discarding a start we asked to tear down → its onExit is intentional,
        // same as any other user-driven stop (see stopSshIntentional).
        (live as SshSession).intentionalExit = true;
        this.sshManager?.stop(sessionId).catch(() => {});
      } else this.stopPtyIntentionally(live as PtySession);
      this.sessions.delete(sessionId);
    }
    if (reason === "removed") {
      // Panel is gone: drop any failed-spawn marker and tell the runtime to
      // destroy the replay — which also unsubscribes the id on the remote
      // server, correct since the pane no longer exists.
      this.failedSpawns.delete(sessionId);
      this.emit("terminal:removed", { sessionId });
    } else {
      // "disconnected": the panel stays (closeSession/removeSession keeps it and
      // never emits terminal:removed). Emitting it here would unsubscribe the
      // still-visible id on the remote server, freezing a reconnect. Instead
      // keep it subscribed and track the late connect's orphan replay via
      // failedSpawns, so a later panel removal still cleans it and a reconnect
      // clears it via terminal:spawned.
      this.failedSpawns.add(sessionId);
    }
  }

  /** Whether a live PTY session currently exists for this id — used by the
   * Companion-loop create flow to require a live Primary conversation rather
   * than silently attaching to a dead/never-started panel. */
  hasSession(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  /**
   * Stop a pure ssh2 session (`kind: "ssh"`) as an INTENTIONAL teardown so its
   * onExit reports `intentional: true` — the runtime then clears the replay
   * instead of appending a spurious `[process exited]` line and possibly
   * raising an unexpected-exit alert. Centralizes the marking the PTY path gets
   * from PTY teardown: the flag lives on the session object, so it can't
   * go stale if stop() fires no onExit, and never bleeds into a later reconnect
   * (which is a fresh object). Returns the stop() promise for callers that await
   * teardown (restart, workspace removal).
   */
  private stopSshIntentional(sessionId: string): Promise<void> {
    this.cancelTerminalWrites(sessionId);
    const session = this.sessions.get(sessionId);
    if (session?.kind === "ssh") (session as SshSession).intentionalExit = true;
    return this.sshManager?.stop(sessionId).catch(() => {}) ?? Promise.resolve();
  }

  private stopPtyIntentionally(session: PtySession): void {
    session.intentionalExit = true;
    session.releaseSandbox?.();
    session.processHandle?.kill();
  }

  // NOTE (multi-window audit): the state.activeWorkspaceId default below is
  // the LEGACY single-window mirror ("last activation anywhere"). Every
  // UI-triggered call path passes an explicit workspaceId resolved from the
  // caller's viewer (window slot / remote client); the default only feeds
  // the legacy payload.workspace snapshot, which multi-window renderers
  // ignore in favor of their own slot-scoped selection.
  getWorkspace(
    state: AppState,
    workspaceId: string = state.activeWorkspaceId || state.activeProjectId || "",
  ): {
    workspace: WorkspaceState;
    project: WorkspaceState;
    sessions: Array<{
      sessionId: string;
      panelId: string;
      title: string;
      command: string;
      launch: PanelState["launch"];
      startup: string | undefined;
      status: SessionStatus | "idle";
    }>;
  } | null {
    const workspace = findWorkspace(state, workspaceId);
    if (!workspace) {
      return null;
    }

    return {
      workspace,
      project: workspace,
      sessions: workspace.panels
        .filter((panel) => !isBrowserPanel(panel))
        .map((panel) => {
          const runtimeSession = this.sessions.get(createSessionId(workspace.id, panel.id));
          return {
            sessionId: createSessionId(workspace.id, panel.id),
            panelId: panel.id,
            title: panel.title,
            command: panel.command,
            launch: panel.launch,
            startup: panel.startup,
            status: runtimeSession?.status || "idle",
          };
        }),
    };
  }

  /** Whether each running local terminal was actually launched inside the sandbox (true) or not (false). */
  getIsolationMap(): Record<string, boolean> {
    const map: Record<string, boolean> = {};
    for (const [id, session] of this.sessions) {
      if (session.status !== "running" || session.kind === "ssh") continue;
      map[id] = (session as PtySession).sandboxed === true;
    }
    return map;
  }

  resolveDefaultSessionId(
    state: AppState,
    workspaceId: string = state.activeWorkspaceId || state.activeProjectId || "",
  ): string | null {
    const workspace = findWorkspace(state, workspaceId);
    if (!workspace) {
      return null;
    }

    const activePanelId =
      workspace.activePanelId ||
      workspace.panels.find((panel) => panel.startup !== APP_CONFIG.ui.manualPanelStartup)?.id ||
      workspace.panels[0]?.id;
    return activePanelId ? createSessionId(workspace.id, activePanelId) : null;
  }

  async ensureSession(
    state: AppState,
    sessionId: string,
    options: SessionStartOptions = {},
  ): Promise<RuntimeSession | null> {
    const descriptor = parseSessionId(sessionId);
    if (!descriptor) {
      return null;
    }

    const workspace = findWorkspace(state, descriptor.workspaceId);
    const panel = findPanel(workspace, descriptor.panelId);
    if (!workspace || !panel || isBrowserPanel(panel)) {
      return null;
    }

    const key = createSessionId(workspace.id, panel.id);
    const existing = this.sessions.get(key);
    if (panel.sshMcpEnabled && panel.launch?.kind === "ssh") {
      if (!existing) this.failedSpawns.add(key);
      this.emit("terminal:data", {
        sessionId: key,
        data: "\r\n\x1b[31mSSH tools are available only for local Claude Code or Codex tabs, not SSH connection tabs.\x1b[0m\r\n",
      });
      return null;
    }
    if (existing && existing.status === "running") {
      return existing;
    }
    // Opening an automation's failed agent is inspection. A new supervised run
    // explicitly uses restartSession, which removes the old generation first.
    if (workspace.kind === "automation" && existing?.status === "exited") return existing;

    if (panel.launch?.kind === "ssh") {
      return this.trackSessionStart(key, async (shouldContinue) => {
        if (!this.sshManager) {
          log.warn("SSH panel launched but sshManager is not wired", { sessionId: key });
          return null;
        }
        // Resolve to a host definition: saved host book entry OR the panel's
        // inline ad-hoc config. Inline wins if both are present (shouldn't
        // happen, but quick-connect editing could leave both temporarily).
        let host: HostRecord | undefined;
        if (panel.launch?.sshInline) {
          host = { id: `inline:${key}`, jump: [], ...panel.launch.sshInline } as unknown as HostRecord;
        } else if (panel.launch?.sshHostId) {
          host = this.sshManager.getHost(panel.launch.sshHostId) as HostRecord | undefined;
          if (!host) {
            log.warn("SSH host not found for panel", { sessionId: key, hostId: panel.launch.sshHostId });
            return null;
          }
        } else {
          log.warn("SSH panel has neither sshHostId nor sshInline", { sessionId: key });
          return null;
        }

        let terminalCommand: string | undefined;
        if (panel.launch?.tmux !== undefined) {
          const target = normalizeSshTmuxTarget(panel.launch.tmux);
          if (!target) {
            this.failedSpawns.add(key);
            this.emit("terminal:data", {
              sessionId: key,
              data: "\r\n\x1b[31mInvalid tmux session name. Edit this tab to select a tmux session.\x1b[0m\r\n",
            });
            return null;
          }
          terminalCommand = buildSshTmuxAttachCommand(target);
        }
        if (options.sshPasswordSignIn) host = withPasswordSignIn(host);
        const mode = resolveSshLaunchVia(
          host.advanced?.launchVia,
          state.settings?.ssh?.defaultLaunchVia,
          APP_CONFIG.ssh.defaultLaunchVia as "ssh2" | "system-ssh" | "wsl",
        );
        if (!terminalCommand) {
          // A tab command takes precedence over the host's own startup command.
          const tabCommand = panel.command?.trim();
          if (tabCommand) host = { ...host, advanced: { ...host.advanced, command: tabCommand } };
          const remoteCwd = normalizeRemoteCwd(panel.launch?.remoteCwd);
          if (remoteCwd) {
            const command = remoteStartupCommand(remoteCwd, host.advanced?.command || "", {
              keepShell: mode !== "ssh2",
            });
            host = { ...host, advanced: { ...host.advanced, command } };
          }
        }
        if (mode === "system-ssh") {
          return this.ensureSystemSshSession(
            state,
            workspace,
            panel,
            key,
            host,
            shouldContinue,
            undefined,
            terminalCommand,
          );
        }
        if (mode === "wsl") {
          return this.ensureWslSshSession(
            state,
            workspace,
            panel,
            key,
            host,
            shouldContinue,
            undefined,
            terminalCommand,
          );
        }
        return this.ensureSshSession(state, workspace, panel, key, host, terminalCommand);
      });
    }

    return this.trackSessionStart(key, (shouldContinue) =>
      this.ensureLocalSession({ state, workspace, panel, sessionId: key }, shouldContinue, options),
    );
  }

  private async ensureLocalSession(
    context: SessionEnvContext,
    shouldContinue: () => boolean,
    options: SessionStartOptions = {},
  ): Promise<RuntimeSession | null> {
    const { state, workspace, panel, sessionId: key } = context;
    const existing = this.sessions.get(key);
    // Isolation fails closed: when the sandbox cannot start, the tab says so and nothing runs unisolated.
    const failSandboxLaunch = (error: unknown): null => {
      const message = error instanceof Error ? error.message : String(error);
      log.error("sandbox launch refused", { sessionId: key, err: message });
      this.sessions.delete(key);
      this.failedSpawns.add(key);
      this.emit("terminal:data", {
        sessionId: key,
        data: `\r\n\x1b[31mIsolated tab not started: ${message}\x1b[0m\r\n`,
      });
      return null;
    };
    const sandbox = this.sandbox;
    let sandboxActive = false;
    if (sandbox) {
      try {
        sandboxActive = await sandbox.prepare(context);
      } catch (error) {
        return shouldContinue() ? failSandboxLaunch(error) : null;
      }
      if (!shouldContinue()) {
        if (sandboxActive) sandbox.release(key);
        return null;
      }
    }

    let launchOverride: SessionLaunchOverride | null;
    if (options.agentSignIn) {
      const command = claudeSignInCommand(panel);
      if (!sandboxActive || !command || !agentSignInAllowed(sandbox, workspace, panel)) {
        if (sandboxActive) sandbox?.release(key);
        return failSandboxLaunch(new Error(AGENT_SIGN_IN_REFUSED));
      }
      launchOverride = { command };
    } else {
      try {
        launchOverride = this.getSessionLaunch?.(context) || null;
      } catch (error) {
        if (sandboxActive) sandbox?.release(key);
        const sshTools = Boolean(panel.sshMcpEnabled);
        if (!sshTools && workspace.internalMcpEnabled !== true && workspace.sshMcpEnabled !== true) throw error;
        this.sessions.delete(key);
        this.failedSpawns.add(key);
        const message = error instanceof Error ? error.message : String(error);
        const lead = sshTools ? "SSH tools" : "MCP tools";
        this.emit("terminal:data", {
          sessionId: key,
          data: `\r\n\x1b[31m${lead} could not be enabled for this tab: ${message}\x1b[0m\r\n`,
        });
        return null;
      }
    }

    // If panel.command is a bare shell invocation (e.g. `wsl -- bash -lic "…"`,
    // `pwsh -NoLogo`, `bash --login`), spawn that shell as the direct PTY
    // child instead of typing the command into the OS default shell. Avoids
    // the double-PTY layering (ConPTY → default shell → wsl/pwsh/…) that
    // breaks SIGWINCH propagation on Windows — inner shell would otherwise
    // stick at the default 80×24 and `tput lines` would lie.
    const directShellLauncher =
      !launchOverride?.file && !panel.launch?.file ? tryDirectShellSpawn(panel.command) : null;

    let launcher: { file: string; args: string[] } = launchOverride?.file
      ? {
          file: launchOverride.file,
          args: [...(launchOverride.args || [])],
        }
      : panel.launch?.file
        ? {
            file: panel.launch.file,
            args: [...(panel.launch.args || [])],
          }
        : (directShellLauncher ?? shellConfig());

    const shellIntEnabled = !sandboxActive && state.settings?.notifications?.shellIntegration !== false;
    const baseIntegrationEnv = shellIntegrationEnv(launcher.file, shellIntEnabled);
    // Wire shell-integration into the launcher in the cleanest per-shell way:
    //  - bash/sh: BASH_ENV already invisible, no change
    //  - zsh: ZDOTDIR loader (replaces the visible typed `source <path>`)
    //  - pwsh/powershell: -NoExit -Command "& '<path>'" args (replaces visible `.`)
    // The result tells us whether to skip the legacy typed-source block below.
    const integrationLaunch = applyShellIntegrationLaunch(launcher, baseIntegrationEnv);
    launcher = integrationLaunch.launcher;
    const integrationEnv = integrationLaunch.env;
    const skipTypedSource = integrationLaunch.skipTypedSource;

    // A program launch (agent CLI, custom launch) goes through the login shell like in a terminal; the tab's own
    // shell, a bare-shell command and an isolated launch (the sandbox has its own launcher) are spawned as they are.
    const launchedProgram = launcher.file;
    const shellWrapped =
      (launchOverride?.file || panel.launch?.file) && !sandboxActive && this.loginShell
        ? viaLoginShell(launcher, this.loginShell())
        : null;
    if (shellWrapped) launcher = shellWrapped;

    const { cols: initialCols, rows: initialRows } = this.initialSize(key, existing);

    // Validate cwd before handing it to pty.spawn — on Windows an invalid
    // cwd produces a cryptic "Cannot create process, error code: 267"
    // (ERROR_DIRECTORY) and the panel stays empty with no obvious hint why.
    // Ordinary shells can fall back to the user's home. An isolated launch
    // resolves this against its configured roots in sandbox.wrap().
    const requestedCwd = launchOverride?.cwd || panel.cwd || workspace.cwd || "";
    const cwdMissing = requestedCwd && !existsSync(requestedCwd);
    const effectiveCwd = cwdMissing && !sandboxActive ? os.homedir() : requestedCwd;
    if (cwdMissing) {
      log.error("session cwd missing", {
        sessionId: key,
        requestedCwd,
        ...(sandboxActive ? {} : { fallbackCwd: effectiveCwd }),
      });
    }

    log.debug("spawning session", {
      sessionId: key,
      file: launcher.file,
      ...(shellWrapped ? { program: launchedProgram } : {}),
      args: launcher.args,
      cwd: effectiveCwd,
      cols: initialCols,
      rows: initialRows,
      shellIntegration: shellIntEnabled,
    });

    let processHandle: IPty;
    try {
      const inheritedEnv = withoutSessionIdentity(process.env);
      for (const key of Object.keys(inheritedEnv)) {
        if (
          key.startsWith("STRIDETERM_SSH_MCP_") ||
          key.startsWith(INTERNAL_MCP_ENV_PREFIX) ||
          key.startsWith(REVIEW_GIT_ENV_PREFIX)
        )
          delete inheritedEnv[key];
      }
      // This launch's own backend declaration (main.ts defaults it to prod) must not leak into
      // user shells: a dev.ps1 started from one would otherwise run against prod.
      delete inheritedEnv.STRIDETERM_ENV;
      // The terminal strIDEterm was started from says nothing about this one's background;
      // getSessionEnv sets COLORFGBG when the app theme is known.
      delete inheritedEnv.COLORFGBG;
      // Same for the launcher variables this launch's build detection read: a strIDEterm started
      // from the shell would take them for its own.
      for (const name of DISTRIBUTION_LAUNCHER_ENV) delete inheritedEnv[name];
      // Codex 0.179 detects Kitty graphics by substring in TERM_PROGRAM.
      // Keep the normal terminfo name for shells and child programs.
      const codexGraphics =
        !process.env.STRIDETERM_TERM_NAME &&
        !process.env.STRIDETERM_TERM_PROGRAM &&
        parseAgentCommand(panel.command)?.provider === "codex";
      const spawnEnv = {
        ...inheritedEnv,
        ...integrationEnv,
        TERM_PROGRAM: codexGraphics ? "strideterm-kitty" : APP_CONFIG.session.termProgram,
        FORCE_COLOR: APP_CONFIG.session.forceColor,
        ...(this.getSessionEnv?.(context) || {}),
        ...withoutSessionIdentity(launchOverride?.env),
      } as Record<string, string>;
      let spawnFile = launcher.file;
      let spawnArgs = launcher.args;
      let spawnCwd = effectiveCwd;
      let finalEnv = spawnEnv;
      if (sandboxActive && sandbox) {
        try {
          const wrapped = sandbox.wrap({
            ...context,
            launcher,
            cwd: effectiveCwd,
            env: spawnEnv,
          });
          spawnFile = wrapped.file;
          spawnArgs = wrapped.args;
          spawnCwd = wrapped.cwd;
          finalEnv = wrapped.env;
        } catch (error) {
          sandbox.release(key);
          return failSandboxLaunch(error);
        }
      }
      processHandle = this.spawnPty(spawnFile, spawnArgs, {
        name: APP_CONFIG.session.termName,
        cols: initialCols,
        rows: initialRows,
        cwd: spawnCwd,
        env: finalEnv,
      });
    } catch (error: unknown) {
      if (sandboxActive) sandbox?.release(key);
      const message = (error as Error)?.message || String(error);
      // Logged at error level: a failed spawn leaves the panel showing "0 running"
      // with an empty terminal viewport — visible to the user, so they deserve
      // to see it in the log even when the level is set to "error".
      log.error("PTY spawn failed", { sessionId: key, file: launcher.file, err: message });
      // Remember the failed id: the error text below is recorded in the runtime's
      // replay store, but the session is never inserted into `sessions`, so only
      // failedSpawns can drive its terminal:removed cleanup when the panel goes.
      this.failedSpawns.add(key);
      this.emit("terminal:data", {
        sessionId: key,
        data: `\r\n\x1b[31mFailed to launch terminal: ${message}\x1b[0m\r\n`,
      });
      return null;
    }

    const session: PtySession = {
      id: key,
      workspaceId: workspace.id,
      panelId: panel.id,
      title: panel.title,
      command: panel.command,
      cols: initialCols,
      rows: initialRows,
      status: "running",
      processHandle,
      sandboxed: sandboxActive,
    };
    if (sandboxActive && sandbox) {
      session.releaseSandbox = () => {
        delete session.releaseSandbox;
        sandbox.release(key);
      };
    }

    processHandle.onData((data) => {
      const current = this.sessions.get(session.id);
      if (current && current !== session) return;
      this.emit("terminal:data", { sessionId: session.id, data });
    });

    processHandle.onExit(({ exitCode }) => {
      const current = this.sessions.get(session.id);
      session.status = "exited";
      session.processHandle = null;
      const intentional = session.intentionalExit === true;
      if (current && current !== session) return;
      session.releaseSandbox?.();
      if (current === session) this.cancelTerminalWrites(session.id);
      log.debug("session exited", { sessionId: session.id, exitCode, intentional });
      // The tab shows the shell's "command not found"; the log gets it too.
      if (shellWrapped && exitCode === 127 && !intentional) {
        log.warn("tab program not found by the login shell", {
          sessionId: session.id,
          program: launchedProgram,
          shell: shellWrapped.file,
        });
      }
      this.emit("terminal:exit", {
        sessionId: session.id,
        exitCode,
        intentional,
      });
    });

    this.sessions.set(key, session);
    const cell = this.pendingInitialSizes.get(key)?.cell ?? existing?.cell;
    this.pendingInitialSizes.delete(key);
    if (cell) this.resizeSession(key, initialCols, initialRows, state, cell);
    // A live session now owns this id → it is no longer a failed-spawn orphan
    // (a retry succeeded); syncWithState will clean it up via `sessions`.
    this.failedSpawns.delete(key);
    // New process generation under this sessionId (fresh spawn OR implicit
    // respawn of an exited session, e.g. via ensureSession on workspace
    // activation). The runtime clears the previous generation's replay on
    // this event — data events dispatch async, so this always precedes the
    // first output of the new process.
    // `sandboxed` tells the runtime to publish the isolation map now: the tab's "isolated" badge reads it from the payload.
    this.emit("terminal:spawned", { sessionId: key, ...(sandboxActive ? { sandboxed: true } : {}) });

    if (cwdMissing) {
      const fallback = sandboxActive ? "a workspace folder" : effectiveCwd;
      setTimeout(
        () => {
          this.emit("terminal:data", {
            sessionId: key,
            data: `\r\n\x1b[33mWarning: workspace cwd "${requestedCwd}" does not exist — opened in ${fallback}.\x1b[0m\r\n`,
          });
        },
        Math.max(APP_CONFIG.session.shellLaunchDelayMs - 10, 10),
      );
    }

    const injectedCommand =
      typeof launchOverride?.command === "string" && launchOverride.command.trim()
        ? launchOverride.command
        : !panel.launch?.file && !launchOverride?.file && !directShellLauncher
          ? panel.command
          : "";

    // Fallback typed-source path. Only fires for shells we don't know how to
    // integrate cleanly (i.e. neither bash/sh via BASH_ENV, nor zsh via
    // ZDOTDIR loader, nor pwsh via -Command). applyShellIntegrationLaunch
    // returns skipTypedSource=false only in that defensive case.
    const integrationScript = integrationEnv.STRIDETERM_SHELL_INTEGRATION_SCRIPT;
    if (
      !sandboxActive &&
      !skipTypedSource &&
      integrationScript &&
      session.status === "running" &&
      session.processHandle
    ) {
      const base = shellBasename(launcher.file);
      let sourceCmd = "";
      if (base === "zsh") {
        sourceCmd = `source "${integrationScript}"`;
      } else if (base === "pwsh" || base === "powershell") {
        sourceCmd = `. "${integrationScript}"`;
      }
      if (sourceCmd) {
        setTimeout(
          () => {
            if (session.status === "running" && session.processHandle && this.sessions.get(session.id) === session) {
              this.writeToSession(session.id, `${sourceCmd}\r`);
            }
          },
          Math.max(APP_CONFIG.session.shellLaunchDelayMs - 10, 10),
        );
      }
    }

    if (!launchOverride?.skipCommandInjection && injectedCommand) {
      session.commandTypedIntoShell = true;
      setTimeout(() => {
        if (session.status === "running" && session.processHandle && this.sessions.get(session.id) === session) {
          this.writeToSession(session.id, `${injectedCommand}\r`);
        }
      }, APP_CONFIG.session.shellLaunchDelayMs);
    }

    return session;
  }

  retainTemporarySession(sessionId: string): void {
    this.temporarySessionIds.add(sessionId);
  }

  releaseTemporarySession(sessionId: string): void {
    this.temporarySessionIds.delete(sessionId);
  }

  async registerProcessSession(
    sessionId: string,
    workspace: WorkspaceState,
    panel: PanelState,
    processHandle: IPty,
    meta: Partial<PtySession>,
  ): Promise<PtySession> {
    const existing = this.sessions.get(sessionId) as PtySession | undefined;
    const session: PtySession = {
      id: sessionId,
      workspaceId: workspace.id,
      panelId: panel.id,
      title: panel.title,
      command: panel.command,
      cols: existing?.cols || APP_CONFIG.session.defaultCols,
      rows: existing?.rows || APP_CONFIG.session.defaultRows,
      status: "running",
      processHandle,
      ...meta,
    };

    processHandle.onData((data) => {
      const current = this.sessions.get(session.id);
      if (current && current !== session) return;
      this.emit("terminal:data", { sessionId: session.id, data });
    });

    processHandle.onExit(({ exitCode }) => {
      const current = this.sessions.get(session.id);
      session.status = "exited";
      session.processHandle = null;
      const intentional = session.intentionalExit === true;
      if (meta.cleanupFn) {
        meta
          .cleanupFn()
          .catch((err: unknown) => log.warn("ssh key cleanup error", { err: (err as Error)?.message || String(err) }));
      }
      if (current && current !== session) return;
      if (current === session) this.cancelTerminalWrites(session.id);
      log.debug("session exited", { sessionId: session.id, exitCode, intentional });
      this.emit("terminal:exit", {
        sessionId: session.id,
        exitCode,
        intentional,
      });
      if (session.kind === "ssh-system" || session.kind === "ssh-wsl") {
        this.emit("ssh:connection-state", {
          sessionId,
          hostId: session.sshHostId || "",
          status: "disconnected",
          connected: false,
        });
      }
    });

    this.sessions.set(sessionId, session);
    // A live session now owns this id → it is no longer a failed-spawn orphan
    // (a retry succeeded), same as the local PTY path.
    this.failedSpawns.delete(sessionId);
    // New process generation registered under this sessionId — same replay
    // boundary as the PTY spawn path above.
    this.emit("terminal:spawned", { sessionId });
    if (session.kind === "ssh-system" || session.kind === "ssh-wsl") {
      this.emit("ssh:connection-state", {
        sessionId,
        hostId: session.sshHostId || "",
        status: "process-running",
        connected: false,
      });
    }
    this.applyPendingSize(sessionId);
    return session;
  }

  /** The size a new terminal starts at: what its pane reported before it started, else the last measured pane. */
  private initialSize(sessionId: string, existing?: { cols?: number; rows?: number }): { cols: number; rows: number } {
    const pendingSize = this.pendingInitialSizes.get(sessionId);
    return {
      cols: Math.max(
        pendingSize?.cols || existing?.cols || this.lastReportedSize?.cols || APP_CONFIG.session.defaultCols,
        APP_CONFIG.session.minCols,
      ),
      rows: Math.max(
        pendingSize?.rows || existing?.rows || this.lastReportedSize?.rows || APP_CONFIG.session.defaultRows,
        APP_CONFIG.session.minRows,
      ),
    };
  }

  /**
   * An SSH connect can wait on a handshake or a password prompt for a long time, and a pane that was
   * measured meanwhile does not report its size again — the size it sent then is applied now.
   */
  private applyPendingSize(sessionId: string): void {
    const pendingSize = this.pendingInitialSizes.get(sessionId);
    this.pendingInitialSizes.delete(sessionId);
    if (pendingSize) this.resizeSession(sessionId, pendingSize.cols, pendingSize.rows);
  }

  async ensureSystemSshSession(
    _state: AppState,
    workspace: WorkspaceState,
    panel: PanelState,
    sessionId: string,
    host: HostRecord,
    shouldContinue: () => boolean = () => true,
    probeMarker?: string,
    terminalCommand?: string,
  ): Promise<RuntimeSession | null> {
    const existing = this.sessions.get(sessionId);
    if (existing && existing.status === "running") return existing;

    const { args, cleanupFn } = await buildSystemSshArgs(host, this.sshManager!.credentialStore, {
      sshManager: this.sshManager,
      probeMarker,
      terminalCommand,
      dataDir: this.dataDir,
    });
    if (!shouldContinue()) {
      await cleanupFn();
      return null;
    }
    const sshExec = systemSshExecutable(host, _state.settings?.ssh);

    log.debug("spawning system-ssh session", { sessionId, host: host.host, user: host.username });
    const size = this.initialSize(sessionId);

    // Effect-based spawn — PtySpawnError carries typed context; cleanup runs
    // automatically via the scope created in buildSystemSshArgs.
    const spawnResult = await runEffect(
      Effect.tryPromise({
        try: () =>
          Promise.resolve(
            this.spawnPty(sshExec, args, {
              name: APP_CONFIG.session.termName,
              cols: size.cols,
              rows: size.rows,
              cwd: os.homedir(),
              env: { ...withoutSessionIdentity(process.env), ...withoutSessionIdentity(host.advanced?.env) },
            }),
          ),
        catch: (err) =>
          new PtySpawnError({
            cmd: sshExec,
            args,
            cause: err,
          }),
      }).pipe(
        Effect.tapError((e) =>
          Effect.sync(() => {
            const causeErr = e.cause as { message?: string; code?: string } | undefined;
            const errMsg = causeErr?.message || String(e.cause) || "spawn failed";
            const isMissing = causeErr?.code === "ENOENT" || /file not found/i.test(errMsg);
            log.warn("system-ssh spawn failed", {
              sessionId,
              exec: sshExec,
              error: errMsg,
              hint: isMissing
                ? `Could not find “${sshExec}” on PATH. Configure Settings → SSH → Settings → Advanced settings → Custom SSH executable, or install OpenSSH (Windows: Settings → Apps → Optional features → OpenSSH Client).`
                : undefined,
            });
          }),
        ),
      ),
      (error) => error,
    ).catch(async (err: unknown) => {
      const msg = (err as { cause?: Error })?.cause?.message ?? String(err);
      await cleanupFn();
      // No session is ever inserted for a failed spawn, but the error banner
      // below is recorded in the runtime's replay store — only failedSpawns can
      // drive its terminal:removed cleanup once the panel is gone.
      this.failedSpawns.add(sessionId);
      this.emit("ssh:connection-state", { sessionId, hostId: host.id, status: "error", connected: false, error: msg });
      this.emit("terminal:data", {
        sessionId,
        data:
          `\r\n\x1b[31m✗ Failed to launch system ssh (${sshExec}): ${msg}\x1b[0m\r\n` +
          `\x1b[90m  Check Settings → SSH → Settings → Advanced settings → Custom SSH executable, or install the OpenSSH client.\x1b[0m\r\n`,
      });
      return null;
    });

    if (!spawnResult) return null;
    if (!shouldContinue()) {
      try {
        spawnResult.kill();
      } finally {
        await cleanupFn();
      }
      return null;
    }

    const registered = await this.registerProcessSession(sessionId, workspace, panel, spawnResult, {
      ...size,
      kind: "ssh-system",
      sshHostId: host.id,
      cleanupFn,
    });
    if (!shouldContinue()) {
      if (this.sessions.get(sessionId) === registered) this.removeSession(sessionId);
      return null;
    }
    return registered;
  }

  async ensureWslSshSession(
    _state: AppState,
    workspace: WorkspaceState,
    panel: PanelState,
    sessionId: string,
    host: HostRecord,
    shouldContinue: () => boolean = () => true,
    probeMarker?: string,
    terminalCommand?: string,
  ): Promise<RuntimeSession | null> {
    const existing = this.sessions.get(sessionId);
    if (existing && existing.status === "running") return existing;

    if (process.platform !== "win32") {
      // Surfaced as replay-recorded output with no session — mark it so the
      // panel's removal can still reach its replay via failedSpawns cleanup.
      this.failedSpawns.add(sessionId);
      this.emit("terminal:data", {
        sessionId,
        data: "\r\n\x1b[31m✗ WSL launch mode is Windows-only\x1b[0m\r\n",
      });
      return null;
    }

    const wsl = await resolveWslSshLaunch(host, _state.settings?.ssh);
    if (!shouldContinue()) return null;
    if (!wsl) {
      this.failedSpawns.add(sessionId);
      this.emit("ssh:connection-state", {
        sessionId,
        hostId: host.id,
        status: "error",
        connected: false,
        error: "No usable WSL distribution is available for SSH",
      });
      this.emit("terminal:data", {
        sessionId,
        data: "\r\n\x1b[31m✗ No usable WSL distribution is available for SSH\x1b[0m\r\n",
      });
      return null;
    }
    const { distro, wslUser, prefix } = wsl;
    const { args: sshArgs, cleanupFn } = await buildSystemSshArgs(host, this.sshManager!.credentialStore, {
      distro,
      wslUser,
      sshManager: this.sshManager,
      probeMarker,
      terminalCommand,
    });
    if (!shouldContinue()) {
      await cleanupFn();
      return null;
    }

    const args = [...prefix, ...sshArgs];

    log.debug("spawning wsl ssh session", { sessionId, distro, host: host.host });
    const size = this.initialSize(sessionId);

    const spawnResult = await runEffect(
      Effect.tryPromise({
        try: () =>
          Promise.resolve(
            this.spawnPty("wsl.exe", args, {
              name: APP_CONFIG.session.termName,
              cols: size.cols,
              rows: size.rows,
              cwd: os.homedir(),
              env: { ...withoutSessionIdentity(process.env), WSL_UTF8: "1" },
            }),
          ),
        catch: (err) =>
          new PtySpawnError({
            cmd: "wsl.exe",
            args,
            cause: err,
          }),
      }).pipe(
        Effect.tapError((e) =>
          Effect.sync(() => {
            log.warn("wsl ssh spawn failed", { sessionId, error: String(e.cause) });
          }),
        ),
      ),
      (error) => error,
    ).catch(async (err: unknown) => {
      const msg = (err as { cause?: Error })?.cause?.message ?? String(err);
      await cleanupFn();
      // Same as system-ssh: no session, but a replay entry for the banner below.
      this.failedSpawns.add(sessionId);
      this.emit("ssh:connection-state", { sessionId, hostId: host.id, status: "error", connected: false, error: msg });
      this.emit("terminal:data", {
        sessionId,
        data:
          `\r\n\x1b[31m✗ Failed to launch wsl.exe: ${msg}\x1b[0m\r\n` +
          `\x1b[90m  Is WSL installed? Run \`wsl --list\` to verify distributions.\x1b[0m\r\n`,
      });
      return null;
    });

    if (!spawnResult) return null;
    if (!shouldContinue()) {
      try {
        spawnResult.kill();
      } finally {
        await cleanupFn();
      }
      return null;
    }

    const registered = await this.registerProcessSession(sessionId, workspace, panel, spawnResult, {
      ...size,
      kind: "ssh-wsl",
      sshHostId: host.id,
      wslDistro: distro,
      cleanupFn,
    });
    if (!shouldContinue()) {
      if (this.sessions.get(sessionId) === registered) this.removeSession(sessionId);
      return null;
    }
    return registered;
  }

  async ensureSshSession(
    _state: AppState,
    workspace: WorkspaceState,
    panel: PanelState,
    sessionId: string,
    host: HostRecord,
    terminalCommand?: string,
  ): Promise<RuntimeSession | null> {
    const existing = this.sessions.get(sessionId);
    if (existing && existing.status === "running") {
      return existing;
    }

    const session: SshSession = {
      id: sessionId,
      workspaceId: workspace.id,
      panelId: panel.id,
      title: panel.title,
      command: panel.command,
      ...this.initialSize(sessionId),
      status: "running",
      kind: "ssh",
      processHandle: null,
      sshHostId: panel.launch?.sshHostId || null,
      sshInline: Boolean(panel.launch?.sshInline),
    };

    // Pick the right argument shape for SshManager: saved host by id, or
    // caller-provided host object for inline ad-hoc.
    const createArgs: Parameters<SshManager["createSession"]>[0] = {
      sessionId,
      cols: session.cols,
      rows: session.rows,
      onData: (data) => this.emit("terminal:data", { sessionId, data }),
      onExit: ({ exitCode }) => {
        if (this.sessions.get(sessionId) === session) this.cancelTerminalWrites(sessionId);
        session.status = "exited";
        // Pure ssh2 sessions have no PTY handle and are torn down via
        // sshManager.stop(); anything else is a genuine unexpected exit.
        const intentional = session.intentionalExit === true;
        this.emit("terminal:exit", { sessionId, exitCode, intentional });
      },
    };
    if (panel.launch?.sshInline) {
      createArgs.inlineHost = panel.launch.sshInline;
    } else {
      createArgs.hostId = panel.launch?.sshHostId;
    }
    // SshManager re-resolves the host from id/inlineHost, so the tab's command (and directory) travels separately.
    if (terminalCommand) {
      createArgs.terminalCommand = terminalCommand;
    } else if (panel.command?.trim() || normalizeRemoteCwd(panel.launch?.remoteCwd)) {
      createArgs.startupCommand = host.advanced?.command;
    }
    if (host.advanced?.passwordSignIn === true) createArgs.authOverride = host.auth;

    // New generation boundary — emitted BEFORE createSession because the
    // onData callback can fire during the await (connection banners) and that
    // output already belongs to the new generation's replay.
    this.emit("terminal:spawned", { sessionId });

    try {
      await this.sshManager!.createSession(createArgs);
    } catch (err: unknown) {
      // SshManager already surfaces the failure via the "ssh:connection-state"
      // event and an inline red banner in the terminal — no need to crash the
      // caller (which is frequently a fire-and-forget `ensureSession` from
      // workspace activation). Swallow the rejection here to prevent
      // UnhandledPromiseRejectionWarning while still logging for diagnostics.
      log.warn("SSH session start failed", { sessionId, error: (err as Error)?.message || String(err) });
      // terminal:spawned was emitted above and SshManager surfaces the failure
      // as an inline red banner (terminal:data) — both leave a replay entry with
      // no session, so mark it for failedSpawns-driven cleanup on panel removal.
      this.failedSpawns.add(sessionId);
      return null;
    }

    this.sessions.set(sessionId, session);
    // A live session now owns this id → clear any prior failed-spawn marker.
    this.failedSpawns.delete(sessionId);
    this.applyPendingSize(sessionId);
    return session;
  }

  resizeSession(sessionId: string, cols: number, rows: number, state?: AppState, cell?: TerminalSize["cell"]): void {
    const session = this.sessions.get(sessionId);
    if (!session || session.status !== "running") {
      const descriptor = parseSessionId(sessionId);
      if (!state || !descriptor || createSessionId(descriptor.workspaceId, descriptor.panelId) !== sessionId) {
        return;
      }
      const workspace = findWorkspace(state, descriptor.workspaceId);
      const panel = findPanel(workspace, descriptor.panelId);
      if (!panel || isBrowserPanel(panel)) {
        this.pendingInitialSizes.delete(sessionId);
        return;
      }
      const pendingCols = Math.max(cols, APP_CONFIG.session.minCols);
      const pendingRows = Math.max(rows, APP_CONFIG.session.minRows);
      this.pendingInitialSizes.set(sessionId, { cols: pendingCols, rows: pendingRows, cell });
      // A Built-in SSH connect still in progress opens its shell at this size.
      if (panel.launch?.kind === "ssh") this.sshManager?.resize(sessionId, pendingCols, pendingRows);
      return;
    }

    const nextCols = Math.max(cols, APP_CONFIG.session.minCols);
    const nextRows = Math.max(rows, APP_CONFIG.session.minRows);
    // Only a running terminal's own measurement counts: a size reported for a panel that never starts is no evidence.
    if (cols > 0 && rows > 0) this.lastReportedSize = { cols: nextCols, rows: nextRows };
    if (
      Math.max(session.cols, APP_CONFIG.session.minCols) === nextCols &&
      Math.max(session.rows, APP_CONFIG.session.minRows) === nextRows &&
      (!cell || (session.cell?.width === cell.width && session.cell.height === cell.height))
    ) {
      return;
    }

    log.debug("resizing session", {
      sessionId,
      previousCols: session.cols,
      previousRows: session.rows,
      cols: nextCols,
      rows: nextRows,
    });

    session.cols = nextCols;
    session.rows = nextRows;

    if (session.kind === "ssh") {
      this.sshManager?.resize(sessionId, nextCols, nextRows);
      return;
    }

    const ptySession = session as PtySession;
    if (!ptySession.processHandle) return;

    try {
      // TIOCGWINSZ exposes unsigned 16-bit pixel dimensions. Codex divides them
      // by the grid size and skips Sixel previews if either quotient is zero.
      const metrics = cell ?? session.cell;
      if (metrics && process.platform !== "win32") {
        ptySession.processHandle.resize(nextCols, nextRows, {
          width: Math.min(65535, nextCols * metrics.width),
          height: Math.min(65535, nextRows * metrics.height),
        });
        session.cell = metrics;
      } else {
        ptySession.processHandle.resize(nextCols, nextRows);
      }
    } catch (error: unknown) {
      log.warn("resize failure", { sessionId, err: (error as Error)?.message || String(error) });
    }
  }

  writeToSession(sessionId: string, data: string, signal?: AbortSignal): void {
    if (signal?.aborted) return;
    const queue = this.#terminalWriteQueues.get(sessionId);
    if (queue) {
      queue.pending.push({ data, submit: false, signal });
      return;
    }
    this.#writeNow(sessionId, data);
  }

  submitToSession(sessionId: string, text: string): void {
    if (!text) {
      this.writeToSession(sessionId, "\r");
      return;
    }
    const session = this.sessions.get(sessionId);
    if (!session || session.status !== "running") return;
    let queue = this.#terminalWriteQueues.get(sessionId);
    if (!queue) {
      queue = { session, pending: [], timer: null };
      this.#terminalWriteQueues.set(sessionId, queue);
    }
    queue.pending.push({ data: text, submit: true });
    this.#drainTerminalWriteQueue(sessionId, queue);
  }

  /**
   * Write `steps` in order, holding each step's `pauseAfterMs` before the next
   * one. The app reads each step on its own and has the pause to act on it —
   * which a gap left between two network messages does not guarantee. Writes
   * that arrive meanwhile queue behind the sequence.
   */
  writeSequenceToSession(sessionId: string, steps: Array<{ data: string; pauseAfterMs?: number }>): void {
    const session = this.sessions.get(sessionId);
    if (!session || session.status !== "running") return;
    let queue = this.#terminalWriteQueues.get(sessionId);
    if (!queue) {
      queue = { session, pending: [], timer: null };
      this.#terminalWriteQueues.set(sessionId, queue);
    }
    for (const step of steps) queue.pending.push({ data: step.data, submit: false, pauseAfterMs: step.pauseAfterMs });
    this.#drainTerminalWriteQueue(sessionId, queue);
  }

  #drainTerminalWriteQueue(
    sessionId: string,
    queue: {
      session: RuntimeSession;
      pending: Array<{ data: string; submit: boolean; signal?: AbortSignal; pauseAfterMs?: number }>;
      timer: NodeJS.Timeout | null;
    },
  ): void {
    while (!queue.timer && this.#terminalWriteQueues.get(sessionId) === queue) {
      const operation = queue.pending.shift();
      if (!operation) {
        this.#terminalWriteQueues.delete(sessionId);
        return;
      }
      if (operation.signal?.aborted) continue;
      try {
        const data =
          operation.submit && this.isBracketedPasteEnabled?.(sessionId)
            ? prepareBracketedPaste(operation.data)
            : operation.data;
        this.#writeNow(sessionId, data, queue.session);
      } catch (error) {
        this.cancelTerminalWrites(sessionId);
        log.warn("queued terminal write failed", { sessionId, err: (error as Error)?.message || String(error) });
        return;
      }
      if (operation.submit) {
        queue.timer = setTimeout(() => {
          queue.timer = null;
          if (this.#terminalWriteQueues.get(sessionId) !== queue) return;
          try {
            this.#writeNow(sessionId, "\r", queue.session);
            this.#drainTerminalWriteQueue(sessionId, queue);
          } catch (error) {
            this.cancelTerminalWrites(sessionId);
            log.warn("queued terminal submit failed", { sessionId, err: (error as Error)?.message || String(error) });
          }
        }, 200);
      } else if (operation.pauseAfterMs) {
        queue.timer = setTimeout(() => {
          queue.timer = null;
          if (this.#terminalWriteQueues.get(sessionId) !== queue) return;
          this.#drainTerminalWriteQueue(sessionId, queue);
        }, operation.pauseAfterMs);
      }
    }
  }

  cancelTerminalWrites(sessionId: string): void {
    const queue = this.#terminalWriteQueues.get(sessionId);
    if (!queue) return;
    if (queue.timer) clearTimeout(queue.timer);
    this.#terminalWriteQueues.delete(sessionId);
  }

  #writeNow(sessionId: string, data: string, expectedSession?: RuntimeSession): void {
    const session = this.sessions.get(sessionId);
    if (!session || session.status !== "running" || (expectedSession && session !== expectedSession)) {
      return;
    }

    if (session.kind === "ssh") {
      this.sshManager?.write(sessionId, data);
      return;
    }

    const ptySession = session as PtySession;
    if (!ptySession.processHandle) return;

    ptySession.processHandle.write(data);
  }

  async restartSession(
    getState: () => AppState,
    sessionId: string,
    options: SessionStartOptions = {},
  ): Promise<RuntimeSession | null> {
    // Checked before the running process is stopped, so a refused sign-in leaves the tab as it was.
    if (options.agentSignIn) {
      const descriptor = parseSessionId(sessionId);
      const workspace = descriptor ? findWorkspace(getState(), descriptor.workspaceId) : null;
      const panel = descriptor ? findPanel(workspace, descriptor.panelId) : null;
      if (!agentSignInAllowed(this.sandbox, workspace, panel)) throw new Error(AGENT_SIGN_IN_REFUSED);
    }
    this.cancelTerminalWrites(sessionId);
    const pending = this.startingSessions.get(sessionId);
    if (pending?.canceledReason === "removed") return null;
    let abortConnect: Promise<void> | undefined;
    if (pending) {
      pending.canceledReason = "disconnected";
      if (!this.sessions.has(sessionId)) abortConnect = this.sshManager?.stop(sessionId).catch(() => {});
    }

    // Track the restart while it waits for the previous process to exit, so
    // closing the pane or shutting down also cancels the replacement.
    return this.trackSessionStart(sessionId, async (shouldContinue) => {
      await abortConnect;
      if (!shouldContinue()) return null;
      const current = this.sessions.get(sessionId);
      // The pane keeps its size across a restart and will not report it again.
      if (current && !this.pendingInitialSizes.has(sessionId)) {
        this.pendingInitialSizes.set(sessionId, { cols: current.cols, rows: current.rows, cell: current.cell });
      }
      if (current?.kind === "ssh") {
        await this.stopSshIntentional(sessionId);
      } else if (current?.processHandle) {
        const processHandle = current.processHandle;
        // IPty has onExit(), with a fallback if the process does not exit in time.
        await new Promise<void>((resolve) => {
          const timeout = setTimeout(resolve, 5000);
          processHandle.onExit(() => {
            clearTimeout(timeout);
            resolve();
          });
          this.stopPtyIntentionally(current);
        }).catch(() => {});
      }
      if (!shouldContinue()) return null;
      this.sessions.delete(sessionId);
      // ensureSession takes ownership of tracking the new process synchronously.
      this.startingSessions.delete(sessionId);
      return this.ensureSession(getState(), sessionId, options);
    });
  }

  removeSession(sessionId: string): void {
    this.cancelTerminalWrites(sessionId);
    this.pendingInitialSizes.delete(sessionId);
    // A start still in flight has not inserted its session yet; tombstone its
    // record so the connect is torn down when it resolves instead of resurrecting
    // a session the user just asked to disconnect. "disconnected", not "removed":
    // the panel stays, so the discard must keep the id subscribed for reconnect.
    // Never downgrade an existing "removed" reason (panel/workspace gone): a stale
    // Disconnect racing a prune must NOT turn a removed pane back into a
    // merely-disconnected one, or the late connect would keep the id subscribed
    // and leak its replay for a pane that no longer exists.
    const startRecord = this.startingSessions.get(sessionId);
    if (startRecord && startRecord.canceledReason !== "removed") {
      startRecord.canceledReason = "disconnected";
      // Actively abort the in-flight connect. The tombstone alone only takes
      // effect when the start RESOLVES, but a connect parked on an SSH
      // password / MFA / host-key prompt never resolves on its own — without
      // stop() it (and its open prompt) would leak past the user's Disconnect.
      // Matches removeWorkspaceSessions / syncWithState. The start STAYS in
      // startingSessions so a racing reconnect chains a fresh start after this
      // aborted one is discarded (see trackSessionStart) rather than running a
      // second connect concurrently.
      this.sshManager?.stop(sessionId).catch(() => {});
    }
    const session = this.sessions.get(sessionId);
    if (!session) {
      return;
    }

    if (session.kind === "ssh") {
      // stopSshIntentional's returned promise never rejects (it swallows its
      // own sshManager.stop() error internally) — fire-and-forget since this
      // method is synchronous.
      void this.stopSshIntentional(sessionId);
      // Banner so Disconnect-SSH has visible feedback — otherwise the tab
      // just looks the same as before.
      this.emit("terminal:data", {
        sessionId,
        data: "\r\n\x1b[90m── Disconnected by user\x1b[0m\r\n",
      });
    } else this.stopPtyIntentionally(session as PtySession);
    this.sessions.delete(sessionId);
  }

  removeWorkspaceSessions(workspaceId: string): Promise<void> {
    const exitPromises: Promise<void>[] = [];
    const prefix = `${workspaceId}:`;
    for (const sessionId of this.pendingInitialSizes.keys()) {
      if (sessionId.startsWith(prefix)) this.pendingInitialSizes.delete(sessionId);
    }
    for (const [sessionId, session] of this.sessions.entries()) {
      if (session.workspaceId !== workspaceId) {
        continue;
      }
      this.cancelTerminalWrites(sessionId);

      if (session.kind === "ssh") {
        exitPromises.push(this.stopSshIntentional(sessionId));
      } else {
        const ptySession = session as PtySession;
        if (ptySession.processHandle) {
          const handle = ptySession.processHandle;
          exitPromises.push(
            new Promise<void>((resolve) => {
              const timeout = setTimeout(resolve, 5000);
              handle.onExit(() => {
                clearTimeout(timeout);
                resolve();
              });
            }),
          );
          this.stopPtyIntentionally(ptySession);
        }
      }
      this.sessions.delete(sessionId);
    }

    // Failed-spawn ids never entered `sessions`, so the loop above can't reach
    // them. deleteWorkspace/pruneOrphanedWorkspaces clear this workspace's replay
    // wholesale but never call syncWithState, so without this prune a failed
    // spawn's id would linger in the set until some unrelated future
    // syncWithState — a small unbounded leak. No terminal:removed is emitted:
    // the caller drops the workspace's replay wholesale, matching how the live
    // sessions above are removed silently.
    for (const sessionId of this.failedSpawns) {
      if (sessionId.startsWith(prefix)) this.failedSpawns.delete(sessionId);
    }

    // A slow SSH connect for this workspace may still be in flight (not yet in
    // `sessions`, so the loop above missed it). Tombstone it as "removed" so a
    // late resolve is discarded instead of inserting an orphan session / replay
    // for a workspace that has just been deleted, AND actively cancel it: the
    // tombstone alone only fires on resolve, but a connect parked on an SSH
    // password / host-key prompt never resolves on its own, so without the
    // stop() it (and its prompt) would leak past the workspace's deletion.
    for (const [sessionId, record] of this.startingSessions) {
      if (!sessionId.startsWith(prefix)) continue;
      record.canceledReason = "removed";
      this.sshManager?.stop(sessionId).catch(() => {});
    }

    return exitPromises.length ? Promise.all(exitPromises).then(() => {}) : Promise.resolve();
  }

  syncWithState(state: AppState): void {
    const validSessionIds = new Set<string>();
    for (const workspace of state.workspaces || state.projects || []) {
      for (const panel of workspace.panels) {
        validSessionIds.add(createSessionId(workspace.id, panel.id));
      }
    }

    for (const [sessionId, session] of this.sessions.entries()) {
      if (sessionId.startsWith("ssh-test:") || this.temporarySessionIds.has(sessionId)) continue;
      if (validSessionIds.has(sessionId)) {
        continue;
      }
      this.cancelTerminalWrites(sessionId);

      if (session.kind === "ssh") {
        void this.stopSshIntentional(sessionId);
      } else this.stopPtyIntentionally(session as PtySession);
      this.sessions.delete(sessionId);
      // The panel is gone from state entirely (not a restart) → let the runtime
      // drop its replay so removed panels don't leak replay memory and their
      // stale replay can't be re-served on a later subscribe.
      this.emit("terminal:removed", { sessionId });
    }

    // Failed-spawn ids never entered `sessions`, so the loop above can't reach
    // them. Prune the ones whose panel is gone here too, or the runtime's replay
    // entry for the surfaced error message leaks for a pane that no longer exists.
    for (const sessionId of this.failedSpawns) {
      if (sessionId.startsWith("ssh-test:") || this.temporarySessionIds.has(sessionId)) continue;
      if (validSessionIds.has(sessionId)) continue;
      this.failedSpawns.delete(sessionId);
      this.emit("terminal:removed", { sessionId });
    }

    for (const sessionId of this.pendingInitialSizes.keys()) {
      if (!validSessionIds.has(sessionId)) this.pendingInitialSizes.delete(sessionId);
    }

    // In-flight starts whose panel is gone from state: tombstone them as
    // "removed" so a late connect resolving after this prune does not re-insert
    // a session or replay for a panel that no longer exists (the loops above
    // only see `sessions` and `failedSpawns`, never a still-pending start), AND
    // actively cancel them — a connect hung on an SSH prompt never resolves to
    // trigger the tombstone discard, so it would otherwise leak past the prune.
    for (const [sessionId, record] of this.startingSessions) {
      if (
        validSessionIds.has(sessionId) ||
        sessionId.startsWith("ssh-test:") ||
        this.temporarySessionIds.has(sessionId)
      )
        continue;
      record.canceledReason = "removed";
      this.sshManager?.stop(sessionId).catch(() => {});
    }
  }

  /** Resolves once the killed ConPTY sessions have torn down their worker threads (Windows only; capped). */
  stopAll(): Promise<void> {
    for (const sessionId of this.#terminalWriteQueues.keys()) this.cancelTerminalWrites(sessionId);
    this.pendingInitialSizes.clear();
    const conptyHandles: IPty[] = [];
    for (const [sessionId, session] of this.sessions.entries()) {
      if (session.kind === "ssh") {
        void this.stopSshIntentional(sessionId);
      } else {
        const handle = (session as PtySession).processHandle;
        if (handle && process.platform === "win32") conptyHandles.push(handle);
        this.stopPtyIntentionally(session as PtySession);
      }
    }
    // In-flight SSH connects live in startingSessions, not yet in `sessions`, so
    // the loop above misses them. At shutdown an unfinished handshake / open
    // socket would otherwise survive and hold the Node process open (or emit a
    // late event). Abort each, and tombstone it "removed" so a connect that
    // resolves after this can't re-insert a session into the cleared map.
    for (const [sessionId, record] of this.startingSessions) {
      record.canceledReason = "removed";
      this.sshManager?.stop(sessionId).catch(() => {});
    }
    this.sessions.clear();
    return waitForPtyExits(conptyHandles);
  }
}
