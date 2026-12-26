import { promises as fsp, readdirSync, unlinkSync } from "node:fs";
import crypto from "node:crypto";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { Effect, Exit, Scope } from "effect";
import type { AppState, WorkspaceState, PanelState } from "../shared/types/state.js";
import { ML_DSA_ALGORITHMS, REQUIRED_HYBRID_KEX } from "../shared/ssh-connection.js";
import { APP_CONFIG } from "../../config/app-config.js";
import { usableSshAuth } from "./ssh/ssh-secret-refs.js";
import { runEffect } from "./effect/runtime.js";
import type { SshManager } from "./ssh/ssh-manager.js";
import { detectWslDistros } from "./ssh/ssh-wsl.js";
import {
  getShellIntegrationDir,
  type RuntimeSession,
  type HostRecord,
  shellBasename,
  withoutSessionIdentity,
} from "./session-manager-support.js";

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

export function findWorkspace(state: AppState, workspaceId: string): WorkspaceState | null {
  const workspaces = state.workspaces || state.projects || [];
  return workspaces.find((workspace) => workspace.id === workspaceId) ?? null;
}

export function findPanel(workspace: WorkspaceState | null, panelId: string): PanelState | null {
  return workspace?.panels.find((panel) => panel.id === panelId) ?? null;
}

export function isBrowserPanel(panel: PanelState | null): boolean {
  return panel != null && /^https?:\/\//i.test(panel.command || "");
}

export type SshSettings = Partial<AppState["settings"]["ssh"]>;

export interface BuildSshArgsOpts {
  distro?: string | null;
  wslUser?: string | null;
  sshManager?: SshManager | null;
  probeMarker?: string;
  terminalCommand?: string;
  nonInteractiveCommand?: string;
  dataDir?: string;
  /** What starts the OpenSSH that gets these arguments, so that it can be asked what it supports. */
  sshCommand?: string[];
}

export interface BuildSshArgsResult {
  args: string[];
  cleanupFn: () => Promise<void>;
}

// Not the OS temp directory: the agent sandbox may read that one, but not the app's data directory.
export function sshKeyDir(dataDir: string): string {
  return path.join(dataDir, "ssh-keys");
}

// A crash leaves a decrypted key behind, and nothing else ever cleans this folder.
export function removeLeftoverSshKeys(dataDir: string): void {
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
export function acquireSshKeyFile(privKey: string, distro: string | null, wslUser?: string | null, dataDir?: string) {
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

export function runWslCommand(distro: string, args: string[], input?: string, user?: string | null): Promise<void> {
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

/** A user-facing policy conflict detected before starting OpenSSH. */
export class SshPolicyError extends Error {}

/**
 * The name this client gives the ML-DSA + Ed25519 signature. OpenSSH refuses to start when an option lists a name it
 * does not know, so both names cannot be passed. A wildcard would also allow certificates, and the shell in WSL would
 * expand it.
 */
async function mlDsaAlgorithm([file, ...prefix]: string[], env: NodeJS.ProcessEnv): Promise<string> {
  let supported: string[];
  try {
    const { stdout } = await promisify(execFile)(file, [...prefix, "-Q", "HostKeyAlgorithms"], {
      env,
      windowsHide: true,
      // A stopped WSL distribution has to start first.
      timeout: 20_000,
    });
    supported = stdout.split(/\r?\n/).map((line) => line.trim());
  } catch (error) {
    throw new SshPolicyError(
      `This host requires ML-DSA + Ed25519 signatures, but strIDEterm could not ask OpenSSH whether it supports them: ${(error as Error).message}`,
    );
  }
  const name = ML_DSA_ALGORITHMS.find((algorithm) => supported.includes(algorithm));
  if (!name) {
    throw new SshPolicyError(
      "This host requires ML-DSA + Ed25519 signatures, which the installed OpenSSH does not support. Update OpenSSH or turn the requirement off.",
    );
  }
  return name;
}

export async function buildSystemSshArgs(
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
    sshCommand = ["ssh"],
  }: BuildSshArgsOpts = {},
): Promise<BuildSshArgsResult> {
  host = { ...host, auth: usableSshAuth(host.auth) };
  const args: string[] = [];
  const requireHybridKex = host.advanced?.requireHybridKex === true;
  const requireMlDsa = host.advanced?.requireMlDsa === true;
  const requireSecurity = requireHybridKex || requireMlDsa;
  if (requireMlDsa && host.advanced?.passwordSignIn === true) {
    throw new SshPolicyError(
      "This host requires public-key authentication with ML-DSA + Ed25519. Connect with the configured key instead of choosing password sign-in.",
    );
  }
  if (requireSecurity && Array.isArray(host.jump) && host.jump.length > 0) {
    throw new SshPolicyError(
      "The selected security requirements cannot be enforced through ProxyJump. This host requires a direct OpenSSH connection.",
    );
  }
  // OpenSSH command-line options for a connection do not apply to ProxyJump
  // child connections. The editor warns that these options force a direct connection.
  if (requireSecurity) args.push("-o", "ProxyJump=none", "-o", "ProxyCommand=none");
  if (requireHybridKex) args.push("-o", `KexAlgorithms=${REQUIRED_HYBRID_KEX}`);
  if (requireMlDsa) {
    const algorithm = await mlDsaAlgorithm(sshCommand, {
      ...withoutSessionIdentity(process.env),
      ...(distro ? { WSL_UTF8: "1" } : withoutSessionIdentity(host.advanced?.env)),
    });
    args.push(
      "-o",
      `HostKeyAlgorithms=${algorithm}`,
      "-o",
      `PubkeyAcceptedAlgorithms=${algorithm}`,
      "-o",
      "PubkeyAuthentication=yes",
      "-o",
      "PreferredAuthentications=publickey",
      "-o",
      "PasswordAuthentication=no",
      "-o",
      "KbdInteractiveAuthentication=no",
    );
  }
  // A multiplexed session would inherit the master's previous host key decision.
  if (requireSecurity || host.hostKeyPolicy || nonInteractiveCommand || probeMarker) {
    args.push("-o", "ControlMaster=no", "-o", "ControlPath=none");
  }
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
  } else if (!nonInteractiveCommand && host.hostKeyPolicy === "warn") {
    args.push("-o", "StrictHostKeyChecking=ask");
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
      if (j.advanced?.requireHybridKex === true || j.advanced?.requireMlDsa === true) {
        throw new SshPolicyError(
          "A jump host has security requirements that cannot be enforced for every ProxyJump hop. Check the jump host settings.",
        );
      }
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

export function systemSshExecutable(host: HostRecord, settings?: SshSettings): string {
  // node-pty resolves a relative name literally, without checking PATHEXT.
  return (
    host.advanced?.sshPath ||
    settings?.systemSshPath ||
    APP_CONFIG.ssh.systemSshPath ||
    (process.platform === "win32" ? "ssh.exe" : "ssh")
  );
}

export async function resolveWslSshLaunch(host: HostRecord, settings?: SshSettings) {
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
      sshCommand: ["wsl.exe", ...launch.prefix],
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
  const file = systemSshExecutable(host, settings);
  const result = await buildSystemSshArgs(host, sshManager.credentialStore, {
    sshManager,
    nonInteractiveCommand: command,
    dataDir,
    sshCommand: [file],
  });
  return {
    ...result,
    file,
    env: { ...env, ...withoutSessionIdentity(host.advanced?.env), SSH_ASKPASS_REQUIRE: "never" },
  };
}

// ------ SessionManager -------

/** Why an in-flight start was invalidated by a teardown that raced its connect. */
export type StartCancelReason = "removed" | "disconnected";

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
export interface StartRecord {
  promise: Promise<RuntimeSession | null>;
  canceledReason: StartCancelReason | null;
}
