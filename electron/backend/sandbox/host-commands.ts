import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { accessSync, constants as fsConstants, realpathSync, statSync } from "node:fs";
import path from "node:path";
import {
  SANDBOX_HOST_COMMAND_NAME_RE,
  findBlockedArgs,
  isHostInterpreter,
  validateSandboxHostCommand,
  type SandboxHostCommand,
} from "../../shared/sandbox.js";
import type { AppState } from "../../shared/types/state.js";
import { distroOfPaths, wslPathToWindows } from "../../shared/wsl-paths.js";
import { getLogger } from "../logger.js";
import type { GatewaySession, HostExecResult, HostExecSink } from "./gateway.js";
import { sandboxWorkspaceRoots, workspacePathContains } from "./sandbox-service.js";

const log = getLogger("sandbox");

/**
 * Runs the commands a user listed for an isolated workspace (`sandboxHostCommands`) on the HOST, outside the sandbox.
 * The capability URL is readable inside the sandbox, so anything there can call the gateway route without the shim:
 * every check that matters is made here, on every request, against the workspace as it is stored NOW. The body only
 * names a command, its arguments, a folder and standard input; it never carries an environment.
 */

export const HOST_COMMAND_LIMITS = {
  maxRuntimeMs: 15 * 60_000,
  maxOutputBytes: 64 * 1024 * 1024,
  maxConcurrentPerSession: 4,
  maxArgs: 1000,
  maxArgBytes: 32 * 1024,
  maxStdinBytes: 8 * 1024 * 1024,
  maxCwdLength: 4096,
  /** How long the output streams get to end after the process did (a daemon may keep them open). */
  closeGraceMs: 2000,
} as const;

export type HostCommandLimits = { -readonly [K in keyof typeof HOST_COMMAND_LIMITS]: number };

export interface HostCommandRunnerDeps {
  getState: () => AppState;
  platform?: NodeJS.Platform;
  /** The host's environment: the app's own, whose PATH the login shell filled in. Read for every run. */
  env?: () => NodeJS.ProcessEnv;
  limits?: Partial<HostCommandLimits>;
  /** Test seams. */
  spawnImpl?: (file: string, args: string[], options: SpawnOptions) => ChildProcess;
  killTree?: (child: ChildProcess) => void;
  isExecutable?: (file: string) => boolean;
  realpath?: (target: string) => string;
  isDirectory?: (target: string) => boolean;
  isFile?: (file: string) => boolean;
}

interface ParsedRequest {
  name: string;
  args: string[];
  cwd: string;
  stdin: Buffer | null;
}

class Refusal extends Error {}

const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/u;

/** Only the four known fields are read, each checked; anything else the sandbox sent is ignored. */
function parseRequest(body: unknown, limits: HostCommandLimits): ParsedRequest {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Refusal("The request is malformed.");
  const { name, args, cwd, stdin } = body as Record<string, unknown>;
  // Checked before anything else: the name is logged and echoed back, so it must never be free text.
  if (typeof name !== "string" || !SANDBOX_HOST_COMMAND_NAME_RE.test(name)) {
    throw new Refusal("The request does not name a valid host command.");
  }
  if (!Array.isArray(args) || args.length > limits.maxArgs) {
    throw new Refusal(`A host command takes at most ${limits.maxArgs} arguments.`);
  }
  for (const arg of args) {
    if (typeof arg !== "string" || arg.includes("\0") || Buffer.byteLength(arg) > limits.maxArgBytes) {
      throw new Refusal("An argument is too long or is not text.");
    }
  }
  if (typeof cwd !== "string" || !cwd || cwd.length > limits.maxCwdLength || cwd.includes("\0")) {
    throw new Refusal("The working folder is missing or invalid.");
  }
  let input: Buffer | null = null;
  if (stdin !== undefined && stdin !== null) {
    if (
      typeof stdin !== "string" ||
      !BASE64_RE.test(stdin) ||
      stdin.length > Math.ceil((limits.maxStdinBytes * 4) / 3) + 4
    ) {
      throw new Refusal("The standard input is not valid or is too large.");
    }
    input = Buffer.from(stdin, "base64");
    if (input.length > limits.maxStdinBytes) throw new Refusal("The standard input is too large.");
  }
  return { name, args: args as string[], cwd, stdin: input };
}

/** The environment a host command gets: the app's own, minus strIDEterm's session identity and capabilities. */
export function hostCommandEnv(source: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (upper.startsWith("STRIDETERM_") || upper === "ELECTRON_RUN_AS_NODE") continue;
    env[key] = value;
  }
  return env;
}

function defaultIsExecutable(file: string): boolean {
  try {
    if (!statSync(file).isFile()) return false;
    if (process.platform !== "win32") accessSync(file, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * An interpreter's first fixed argument must be an absolute path to an existing regular file: a relative one would
 * resolve from the folder the agent chose, and a missing one could be created by the agent. Null when fine.
 */
export function hostCommandScriptProblem(
  entry: SandboxHostCommand,
  platform: NodeJS.Platform,
  isFile: (file: string) => boolean = defaultIsFile,
): string | null {
  if (!isHostInterpreter(entry.program)) return null;
  const script = entry.fixedArgs[0] ?? "";
  const flavour = platform === "win32" ? path.win32 : path.posix;
  if (!flavour.isAbsolute(script)) {
    return script
      ? `Host command "${entry.name}": the script "${script}" must be an absolute path, because the agent chooses the working folder.`
      : `Host command "${entry.name}": an interpreter needs the absolute path of its script as the first fixed argument.`;
  }
  if (!isFile(script)) {
    return `Host command "${entry.name}": the script "${script}" does not exist on this machine or is not a regular file.`;
  }
  return null;
}

/** The first problem with the scripts of a list of host commands, or null. */
export function hostCommandsScriptProblem(
  list: readonly SandboxHostCommand[] | undefined,
  platform: NodeJS.Platform,
  isFile?: (file: string) => boolean,
): string | null {
  for (const entry of list ?? []) {
    const problem = hostCommandScriptProblem(entry, platform, isFile);
    if (problem) return problem;
  }
  return null;
}

function defaultIsFile(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

/**
 * The absolute file a program names: an absolute path as it is, a bare name on the PATH (absolute entries only: a
 * relative one would resolve from wherever the app runs). Never a shell, so a Windows `.cmd` or `.bat` is not found.
 */
export function resolveHostProgram(
  program: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  isExecutable: (file: string) => boolean = defaultIsExecutable,
): string | null {
  const flavour = platform === "win32" ? path.win32 : path.posix;
  const hasSeparator = platform === "win32" ? /[\\/]/u.test(program) : program.includes("/");
  if (hasSeparator || flavour.isAbsolute(program)) {
    return flavour.isAbsolute(program) && isExecutable(program) ? program : null;
  }
  const pathKey = Object.keys(env).find((key) =>
    platform === "win32" ? key.toUpperCase() === "PATH" : key === "PATH",
  );
  const directories = (pathKey ? env[pathKey] || "" : "")
    .split(flavour.delimiter)
    .map((entry) => entry.trim().replace(/^"(.*)"$/u, "$1"))
    .filter((entry) => entry && flavour.isAbsolute(entry));
  const names =
    platform === "win32"
      ? /\.(?:exe|com)$/iu.test(program)
        ? [program]
        : [`${program}.exe`, `${program}.com`]
      : [program];
  for (const directory of directories) {
    for (const name of names) {
      const candidate = flavour.join(directory, name);
      if (isExecutable(candidate)) return candidate;
    }
  }
  return null;
}

// Known limitation on Windows: `taskkill /T` walks the tree from the parent's pid, so once the parent has exited it
// cannot find the processes it left behind (no Job Object is used). They outlive the run there.
function defaultKillTree(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid) return;
  try {
    if (process.platform === "win32") {
      spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }).on("error", () => {
        child.kill("SIGKILL");
      });
    } else {
      process.kill(-pid, "SIGKILL");
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ESRCH") return;
    try {
      child.kill("SIGKILL");
    } catch {
      /* already gone */
    }
  }
}

interface Run {
  stop: () => void;
}

export function createHostCommandRunner(deps: HostCommandRunnerDeps) {
  const platform = deps.platform ?? process.platform;
  const limits: HostCommandLimits = { ...HOST_COMMAND_LIMITS, ...deps.limits };
  const spawnFn = deps.spawnImpl ?? ((file, args, options) => spawn(file, args, options));
  const killTree = deps.killTree ?? defaultKillTree;
  const isExecutable = deps.isExecutable ?? defaultIsExecutable;
  const realpath = deps.realpath ?? ((target: string) => realpathSync(target));
  const isDirectory =
    deps.isDirectory ??
    ((target: string) => {
      try {
        return statSync(target).isDirectory();
      } catch {
        return false;
      }
    });
  const runs = new Map<string, Set<Run>>();

  /** The host folder the sandbox's `cwd` is, which must lie inside the workspace's roots (as they are on disk). */
  function hostCwd(workspace: Parameters<typeof sandboxWorkspaceRoots>[0], sandboxCwd: string): string {
    const roots = sandboxWorkspaceRoots(workspace);
    let mapped: string;
    if (platform === "win32") {
      let distro: string | undefined;
      try {
        distro = distroOfPaths(roots);
      } catch {
        throw new Refusal("The workspace folders are in different WSL distributions.");
      }
      mapped = wslPathToWindows(sandboxCwd, distro) ?? "";
    } else {
      mapped = path.isAbsolute(sandboxCwd) ? path.normalize(sandboxCwd) : "";
    }
    if (!mapped) throw new Refusal("The working folder is not inside the workspace.");
    let real: string;
    try {
      real = realpath(mapped);
    } catch {
      throw new Refusal("The working folder does not exist.");
    }
    if (!isDirectory(real)) throw new Refusal("The working folder does not exist.");
    const inside = roots.some((root) => {
      let realRoot = root;
      try {
        realRoot = realpath(root);
      } catch {
        /* a root that is gone contains nothing that exists */
      }
      return workspacePathContains(platform, realRoot, real);
    });
    if (!inside) throw new Refusal("The working folder is not inside the workspace.");
    return real;
  }

  function entryFor(session: GatewaySession, request: ParsedRequest) {
    const workspace = deps.getState().workspaces.find((item) => item.id === session.workspaceId);
    if (!workspace || (workspace.profileId || "default") !== session.profileId) {
      throw new Refusal("This workspace no longer exists.");
    }
    if (workspace.sandboxEnabled !== true)
      throw new Refusal("This workspace is not isolated, so it has no host commands.");
    const entry: SandboxHostCommand | undefined = (workspace.sandboxHostCommands ?? []).find(
      (item) => item.name === request.name,
    );
    if (!entry) throw new Refusal(`"${request.name}" is not a host command of this workspace.`);
    const problem = validateSandboxHostCommand(entry, platform);
    if (problem) throw new Refusal(problem);
    const scriptProblem = hostCommandScriptProblem(entry, platform, deps.isFile);
    if (scriptProblem) throw new Refusal(scriptProblem);
    // The sequence may span the fixed and the agent's arguments, as the program sees them.
    const blocked = findBlockedArgs([...entry.fixedArgs, ...request.args], entry.blockedArgs);
    if (blocked) throw new Refusal(`The arguments "${blocked}" are blocked for "${entry.name}" in this workspace.`);
    return { workspace, entry };
  }

  async function run(
    session: GatewaySession,
    body: unknown,
    signal: AbortSignal,
    sink: HostExecSink,
  ): Promise<HostExecResult> {
    const startedAt = Date.now();
    let name = "";
    const refuse = (reason: string): HostExecResult => {
      log.warn("sandbox host command refused", { workspaceId: session.workspaceId, name, reason });
      sink.write({ error: reason });
      return { outcome: "refused", exitCode: null, bytes: 0 };
    };

    let request: ParsedRequest;
    let spawnPlan: { file: string; args: string[]; cwd: string };
    try {
      request = parseRequest(body, limits);
      name = request.name.slice(0, 64);
      const { workspace, entry } = entryFor(session, request);
      if ((runs.get(session.sessionId)?.size ?? 0) >= limits.maxConcurrentPerSession) {
        throw new Refusal(`At most ${limits.maxConcurrentPerSession} host commands run at once.`);
      }
      const cwd = hostCwd(workspace, request.cwd);
      const file = resolveHostProgram(entry.program, deps.env?.() ?? process.env, platform, isExecutable);
      if (!file) throw new Refusal(`The program of "${entry.name}" was not found on this machine.`);
      spawnPlan = { file, args: [...entry.fixedArgs, ...request.args], cwd };
    } catch (error) {
      if (error instanceof Refusal) return refuse(error.message);
      throw error;
    }

    return new Promise<HostExecResult>((resolve) => {
      let child: ChildProcess;
      try {
        child = spawnFn(spawnPlan.file, spawnPlan.args, {
          cwd: spawnPlan.cwd,
          env: hostCommandEnv(deps.env?.() ?? process.env),
          shell: false,
          windowsHide: true,
          detached: platform !== "win32",
          stdio: ["pipe", "pipe", "pipe"],
        });
      } catch (error) {
        log.warn("sandbox host command failed to start", {
          workspaceId: session.workspaceId,
          name,
          code: (error as NodeJS.ErrnoException)?.code,
        });
        sink.write({ error: "The program could not be started." });
        resolve({ outcome: "failed", exitCode: null, bytes: 0 });
        return;
      }

      let bytes = 0;
      let settled = false;
      let exited: { code: number | null; signal: NodeJS.Signals | null } | null = null;
      let failure: string | null = null;
      let paused = false;
      let graceTimer: NodeJS.Timeout | undefined;
      let killed = false;
      const entryRun: Run = { stop: () => stop(null) };
      const set = runs.get(session.sessionId) ?? new Set<Run>();
      set.add(entryRun);
      runs.set(session.sessionId, set);

      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTimeout(graceTimer);
        signal.removeEventListener("abort", onAbort);
        set.delete(entryRun);
        if (!set.size) runs.delete(session.sessionId);
        const durationMs = Date.now() - startedAt;
        if (failure === null && exited) {
          sink.write({ exit: exited.code, ...(exited.signal ? { signal: exited.signal } : {}) });
        } else if (failure !== null) {
          sink.write({ error: failure });
        }
        // Never the arguments, the folder, the input or the output.
        log.info("sandbox host command", {
          workspaceId: session.workspaceId,
          name,
          exitCode: exited?.code ?? null,
          signal: exited?.signal ?? null,
          durationMs,
        });
        const result: HostExecResult = {
          outcome: failure === null && exited ? "exited" : "failed",
          exitCode: failure === null ? (exited?.code ?? null) : null,
          bytes,
        };
        // Whatever the command left running in the background must not outlive the run (and its limits).
        if (!killed) killTree(child);
        resolve(result);
      };

      /** Kills the whole tree; `reason` is what the client is told, or null when it is gone or the session ended. */
      function stop(reason: string | null) {
        if (settled) return;
        if (failure === null) failure = reason ?? "The host command was stopped.";
        killed = true;
        killTree(child);
        // The process may linger or already be gone: either way the run ends once its streams do, or soon.
        clearTimeout(graceTimer);
        graceTimer = setTimeout(finish, limits.closeGraceMs);
      }
      /** After the exit the streams get a moment to end; not while the client is behind on what they already hold. */
      function armGrace() {
        graceTimer = setTimeout(() => {
          if (paused && failure === null) armGrace();
          else finish();
        }, limits.closeGraceMs);
      }
      const onAbort = () => stop(null);
      signal.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(
        () =>
          stop(`The host command ran longer than ${Math.round(limits.maxRuntimeMs / 60_000)} minutes and was stopped.`),
        limits.maxRuntimeMs,
      );

      const forward = (kind: "o" | "e") => (chunk: Buffer) => {
        if (settled || failure !== null) return;
        bytes += chunk.length;
        if (bytes > limits.maxOutputBytes) {
          stop(
            `The host command printed more than ${Math.round(limits.maxOutputBytes / (1024 * 1024))} MiB and was stopped.`,
          );
          return;
        }
        const frame = kind === "o" ? { o: chunk.toString("base64") } : { e: chunk.toString("base64") };
        if (!sink.write(frame) && !paused) {
          paused = true;
          child.stdout?.pause();
          child.stderr?.pause();
          sink.onDrain(() => {
            paused = false;
            child.stdout?.resume();
            child.stderr?.resume();
          });
        }
      };
      child.stdout?.on("data", forward("o"));
      child.stderr?.on("data", forward("e"));
      child.stdin?.on("error", () => undefined);
      if (request.stdin?.length) child.stdin?.write(request.stdin);
      child.stdin?.end();

      child.on("error", (error: NodeJS.ErrnoException) => {
        log.warn("sandbox host command failed to start", { workspaceId: session.workspaceId, name, code: error.code });
        if (failure === null) failure = "The program could not be started.";
        finish();
      });
      child.on("exit", (code, exitSignal) => {
        if (settled) return;
        exited = { code, signal: exitSignal };
        // Output a daemon left open would hold the answer back; the streams get a moment, then the run ends.
        if (!graceTimer) armGrace();
      });
      child.on("close", (code, closeSignal) => {
        if (settled) return;
        exited ??= { code, signal: closeSignal };
        finish();
      });
    });
  }

  return {
    run,
    /** Kills what one session still runs (its tab closed, or its capability was replaced). */
    release(sessionId: string): void {
      for (const item of [...(runs.get(sessionId) ?? [])]) item.stop();
    },
    /** Kills everything: the app is shutting down. */
    shutdown(): void {
      for (const sessionId of [...runs.keys()]) {
        for (const item of [...(runs.get(sessionId) ?? [])]) item.stop();
      }
    },
    /** Test seam. */
    activeCount: (sessionId: string): number => runs.get(sessionId)?.size ?? 0,
  };
}

export type HostCommandRunner = ReturnType<typeof createHostCommandRunner>;
