import type { SshConnectionSecurity } from "../shared/types/ssh.js";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { TerminalSize } from "../shared/ipc-bridge.js";
import type { IPty } from "node-pty";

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
export function getShellIntegrationDir(): string {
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

export type SessionStatus = "running" | "exited" | "idle";

export interface SessionBase {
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

export interface PtySession extends SessionBase {
  kind?: string;
  processHandle: IPty | null;
  cleanupFn?: () => Promise<void>;
  wslDistro?: string | null;
  sshHostId?: string;
  sshSecurity?: SshConnectionSecurity;
  intentionalExit?: boolean;
  /** Launched inside the sandbox. Fixed at spawn: turning isolation on later does not change a running process. */
  sandboxed?: boolean;
  /** The tab's command is typed into a shell, which takes the terminal back when the program ends. */
  commandTypedIntoShell?: boolean;
  /** Revokes this process's sandbox once, including when its exit arrives after a restart. */
  releaseSandbox?: () => void;
}

export interface SshSession extends SessionBase {
  kind: "ssh";
  processHandle: null;
  sshHostId: string | null;
  sshInline: boolean;
  // Teardown intent belongs to this session object so it cannot leak into a
  // later reconnect under the same id.
  intentionalExit?: boolean;
}

export type RuntimeSession = PtySession | SshSession;

// Loosely-typed host record from ssh-manager (not exported from that module)
export interface HostRecord {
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
    requireHybridKex?: boolean;
    requireMlDsa?: boolean;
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

export function shellBasename(filePath: string): string {
  return path
    .basename(filePath || "")
    .toLowerCase()
    .replace(/\.exe$/, "");
}

export function isHookSessionIdentityKey(key: string): boolean {
  const candidate = process.platform === "win32" ? key.toUpperCase() : key;
  return candidate === "STRIDETERM_NOTIFY_URL" || candidate.startsWith("STRIDETERM_SESSION_");
}

export function withoutSessionIdentity(
  env: Record<string, string | undefined> | null | undefined,
): Record<string, string> {
  if (!env) return {};
  return Object.fromEntries(
    Object.entries(env).filter(([key, value]) => !isHookSessionIdentityKey(key) && value !== undefined),
  ) as Record<string, string>;
}
