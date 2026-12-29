import type { SessionManager } from "./session-manager.js";
import os from "node:os";
import { Effect } from "effect";
import type { AppState, WorkspaceState, PanelState } from "../shared/types/state.js";
import { APP_CONFIG } from "../../config/app-config.js";
import { getLogger } from "./logger.js";
import { runEffect } from "./effect/runtime.js";
import { PtySpawnError } from "./effect/errors/session-errors.js";
import type { SshManager } from "./ssh/ssh-manager.js";
import { normalizeRemoteCwd } from "../shared/ssh-remote-cwd.js";
import {
  type SshSession,
  type RuntimeSession,
  type HostRecord,
  withoutSessionIdentity,
} from "./session-manager-support.js";
import { buildSystemSshArgs, systemSshExecutable, resolveWslSshLaunch } from "./session-ssh-args.js";

const log = getLogger("session-mgr");

export async function ensureSystemSshSession(
  this: SessionManager,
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

  const sshExec = systemSshExecutable(host, _state.settings?.ssh);
  const { args, cleanupFn } = await buildSystemSshArgs(host, this.sshManager!.credentialStore, {
    sshManager: this.sshManager,
    probeMarker,
    terminalCommand,
    dataDir: this.dataDir,
    sshCommand: [sshExec],
  });
  if (!shouldContinue()) {
    await cleanupFn();
    return null;
  }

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
    sshSecurity: {
      mode: "system-ssh",
      requireHybridKex: host.advanced?.requireHybridKex === true,
      requireMlDsa: host.advanced?.requireMlDsa === true,
    },
    cleanupFn,
  });
  if (!shouldContinue()) {
    if (this.sessions.get(sessionId) === registered) this.removeSession(sessionId);
    return null;
  }
  return registered;
}

export async function ensureWslSshSession(
  this: SessionManager,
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
    sshCommand: ["wsl.exe", ...prefix],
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
    sshSecurity: {
      mode: "wsl",
      requireHybridKex: host.advanced?.requireHybridKex === true,
      requireMlDsa: host.advanced?.requireMlDsa === true,
    },
    wslDistro: distro,
    cleanupFn,
  });
  if (!shouldContinue()) {
    if (this.sessions.get(sessionId) === registered) this.removeSession(sessionId);
    return null;
  }
  return registered;
}

export async function ensureSshSession(
  this: SessionManager,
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
  // The earlier spawn marked the replay boundary, before the connection existed.
  this.emit("terminal:ssh-ready", { sessionId });
  return session;
}
