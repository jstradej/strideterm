import { spawn, type ChildProcess } from "node:child_process";

export const EXIT_BACKSTOP_TIMEOUT_MS = 15000;
const POLL_INTERVAL_MS = 500;

const PID_ENV = "STRIDETERM_BACKSTOP_PID";
const TIMEOUT_ENV = "STRIDETERM_BACKSTOP_TIMEOUT_MS";

// Runs under ELECTRON_RUN_AS_NODE in a process of its own. The main process can be stuck in native
// teardown (joining a worker thread), where none of its own timers can fire; this is the only
// thing that can still end it. Plain JS, no imports: it is passed to `-e`.
const BACKSTOP_SCRIPT = `
const pid = Number(process.env.${PID_ENV});
const deadline = Date.now() + Number(process.env.${TIMEOUT_ENV});
if (!Number.isInteger(pid) || pid <= 0 || !Number.isFinite(deadline)) process.exit(0);
const alive = () => {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; }
};
setInterval(() => {
  if (!alive()) process.exit(0);
  if (Date.now() < deadline) return;
  try { process.kill(pid, "SIGKILL"); } catch {}
  process.exit(0);
}, ${POLL_INTERVAL_MS});
`;

export interface ExitBackstopCommand {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}

export function buildExitBackstopCommand(
  pid: number,
  timeoutMs: number,
  execPath: string,
  baseEnv: NodeJS.ProcessEnv,
): ExitBackstopCommand {
  return {
    command: execPath,
    args: ["-e", BACKSTOP_SCRIPT],
    env: { ...baseEnv, ELECTRON_RUN_AS_NODE: "1", [PID_ENV]: String(pid), [TIMEOUT_ENV]: String(timeoutMs) },
  };
}

let armed = false;

type SpawnFn = (command: string, args: string[], options: Parameters<typeof spawn>[2]) => ChildProcess;

/**
 * Arms a detached process that kills this one if it is still alive after the timeout. Returns the
 * watcher's pid, or null when it was already armed or could not start.
 */
export function armExitBackstop(spawnFn: SpawnFn = spawn): number | null {
  if (armed) return null;
  armed = true;
  const { command, args, env } = buildExitBackstopCommand(
    process.pid,
    EXIT_BACKSTOP_TIMEOUT_MS,
    process.execPath,
    process.env,
  );
  const child = spawnFn(command, args, { detached: true, stdio: "ignore", windowsHide: true, env });
  child.on("error", () => {});
  child.unref();
  return child.pid ?? null;
}

export function resetExitBackstopForTests(): void {
  armed = false;
}
