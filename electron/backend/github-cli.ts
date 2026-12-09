/// <reference types="node" />
import { execFile } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { access, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  GH_CLI_MIN_VERSION,
  compareSemver,
  githubAttachmentTypeInfo,
  type GitHubAttachmentFileResult,
  type GitHubAttachmentType,
  type GitHubCliReason,
  type GitHubCliStatus,
} from "../shared/github-issue-attachments.js";
import { getLogger, redactSecrets } from "./logger.js";

/**
 * The GitHub CLI (`gh`), used for one thing: uploading issue attachments with the user's OWN `gh` login.
 *
 * strIDEterm's stored token is never handed to `gh`: the child environment loses every token variable, so `gh`
 * falls back to its own keyring login. `gh` is started with an argument array and no shell.
 */

const log = getLogger("github-cli");

export const GH_STATUS_BUDGET_MS = 25_000;
export const GH_UPLOAD_TIMEOUT_MS = 120_000;
const GH_UPLOAD_MAX_TIMEOUT_MS = 15 * 60_000;
/** Assumes an uplink of at least 256 KiB/s, never below the base timeout and never above 15 minutes. */
export function ghUploadTimeoutMs(bytes: number): number {
  return Math.min(GH_UPLOAD_MAX_TIMEOUT_MS, Math.max(GH_UPLOAD_TIMEOUT_MS, Math.ceil((bytes / (256 * 1024)) * 1000)));
}
const GH_VERSION_TIMEOUT_MS = 6_000;
const GH_USER_TIMEOUT_MS = 12_000;
const GH_AUTH_TIMEOUT_MS = 8_000;
const GH_MAX_BUFFER = 256 * 1024;
export const GH_STATUS_CACHE_MS = 30_000;

/** Token variables that would make `gh` use something other than its own login. */
const STRIPPED_ENV = [
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
  // Host, repository and diagnostics overrides: the command names its own host and repository, and debug output
  // can echo request headers.
  "GH_HOST",
  "GH_REPO",
  "GH_DEBUG",
  "GH_FORCE_TTY",
  "CLICOLOR_FORCE",
];

export function ghChildEnv(source: NodeJS.ProcessEnv, platform: string = process.platform): NodeJS.ProcessEnv {
  const stripped = new Set(STRIPPED_ENV);
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (stripped.has(platform === "win32" ? key.toUpperCase() : key)) continue;
    env[key] = value;
  }
  return {
    ...env,
    GH_TELEMETRY: "false",
    GH_PROMPT_DISABLED: "1",
    GH_NO_UPDATE_NOTIFIER: "1",
    GH_SPINNER_DISABLED: "1",
    NO_COLOR: "1",
  };
}

export interface GhRunResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  /** The process was killed (timeout or output limit): what it did is unknown. */
  killed: boolean;
  /** The executable could not be started. */
  spawnError?: string;
}

export interface GhRunOptions {
  timeoutMs: number;
  cwd?: string;
}

export type GhRunner = (args: string[], options: GhRunOptions) => Promise<GhRunResult>;

export interface GhPlatformDeps {
  platform: string;
  env: NodeJS.ProcessEnv;
  homedir: () => string;
  isExecutable: (file: string) => Promise<boolean>;
}

const defaultDeps = (): GhPlatformDeps => ({
  platform: process.platform,
  env: process.env,
  homedir: () => os.homedir(),
  isExecutable: async (file) => {
    try {
      if (!(await stat(file)).isFile()) return false;
      if (process.platform !== "win32") await access(file, fsConstants.X_OK);
      return true;
    } catch {
      return false;
    }
  },
});

/**
 * Where `gh` may live, in order: the PATH entries (the runtime has merged the login shell's PATH into its own),
 * then the places installers use. A GUI app on macOS may not have Homebrew on its PATH even then.
 */
export function ghSearchDirectories(deps: Pick<GhPlatformDeps, "platform" | "env" | "homedir">): string[] {
  const flavour = deps.platform === "win32" ? path.win32 : path.posix;
  const pathKey = Object.keys(deps.env).find((key) => key.toUpperCase() === "PATH");
  const fromPath = (pathKey ? deps.env[pathKey] || "" : "")
    .split(flavour.delimiter)
    .map((entry) => entry.trim().replace(/^"(.*)"$/, "$1"))
    // A relative entry would resolve `gh` from whatever directory the app runs in.
    .filter((entry) => entry && flavour.isAbsolute(entry));
  const home = deps.homedir();
  const fallback =
    deps.platform === "win32"
      ? [
          deps.env.ProgramFiles && flavour.join(deps.env.ProgramFiles, "GitHub CLI"),
          deps.env["ProgramFiles(x86)"] && flavour.join(deps.env["ProgramFiles(x86)"], "GitHub CLI"),
          deps.env.LOCALAPPDATA && flavour.join(deps.env.LOCALAPPDATA, "Programs", "GitHub CLI"),
          deps.env.LOCALAPPDATA && flavour.join(deps.env.LOCALAPPDATA, "Microsoft", "WinGet", "Links"),
        ]
      : deps.platform === "darwin"
        ? ["/opt/homebrew/bin", "/usr/local/bin", "/opt/local/bin"]
        : [
            "/usr/bin",
            "/usr/local/bin",
            "/home/linuxbrew/.linuxbrew/bin",
            "/snap/bin",
            home && flavour.join(home, ".local", "bin"),
            home && flavour.join(home, "bin"),
          ];
  return [...new Set([...fromPath, ...fallback.filter((entry): entry is string => Boolean(entry))])];
}

/** The absolute path of `gh` (`gh.exe` on Windows, where nothing else is accepted), or undefined. */
export async function resolveGhExecutable(deps: GhPlatformDeps = defaultDeps()): Promise<string | undefined> {
  const flavour = deps.platform === "win32" ? path.win32 : path.posix;
  const name = deps.platform === "win32" ? "gh.exe" : "gh";
  for (const directory of ghSearchDirectories(deps)) {
    const candidate = flavour.join(directory, name);
    if (await deps.isExecutable(candidate)) return candidate;
  }
  return undefined;
}

/** The runner `execFile`s the resolved `gh`: no shell, an argument array, a timeout and an output limit. */
export function createGhRunner(deps: GhPlatformDeps = defaultDeps()): GhRunner {
  return async (args, { timeoutMs, cwd }) => {
    const executable = await resolveGhExecutable(deps);
    if (!executable) return { stdout: "", stderr: "", exitCode: null, killed: false, spawnError: "ENOENT" };
    return new Promise<GhRunResult>((resolve) => {
      execFile(
        executable,
        args,
        {
          env: ghChildEnv(deps.env, deps.platform),
          cwd,
          timeout: timeoutMs,
          maxBuffer: GH_MAX_BUFFER,
          windowsHide: true,
          shell: false,
          encoding: "utf8",
        },
        (error, stdout, stderr) => {
          if (!error) return resolve({ stdout, stderr, exitCode: 0, killed: false });
          const failure = error as NodeJS.ErrnoException & { killed?: boolean };
          const exitCode = typeof failure.code === "number" ? failure.code : null;
          resolve({
            stdout: stdout ?? "",
            stderr: stderr ?? "",
            exitCode,
            killed: failure.killed === true || failure.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
            ...(exitCode === null && failure.killed !== true && typeof failure.code === "string"
              ? { spawnError: failure.code }
              : {}),
          });
        },
      );
    });
  };
}

/** `gh` output made safe to show and to log: no signed URLs, no tokens, no control characters, short. */
export function redactGhOutput(value: string): string {
  return redactSecrets(
    value

      .replace(/\u001b\[[0-9;]*[A-Za-z]/g, "")

      .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, " ")
      .replace(/https?:\/\/\S*[?&](?:jwt|X-Amz-[A-Za-z-]+|token|sig)=\S*/gi, "<signed-url>")
      .replace(/\b(jwt|X-Amz-[A-Za-z-]+)=[^\s&"']+/gi, "$1=<redacted>")
      .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, "<token>")
      .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "<token>")
      // eslint-disable-next-line security/detect-unsafe-regex -- one optional group on a single log line
      .replace(/(Authorization:\s*)\S+(\s+\S+)?/gi, "$1<redacted>"),
  )
    .replace(/[ \t]+/g, " ")
    .trim()
    .slice(0, 400);
}

function firstLine(value: string): string {
  return redactGhOutput(
    value
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .slice(0, 3)
      .join(" "),
  );
}

export function parseGhVersion(output: string): string | undefined {
  return /gh version (\d+\.\d+\.\d+)/.exec(output)?.[1];
}

interface GhFacts {
  at: number;
  /** Start order of the probe, so a slower older probe cannot overwrite a newer result. */
  seq?: number;
  reason: "ok" | "missing" | "too-old" | "not-logged-in" | "check-failed";
  version?: string;
  login?: string;
  detail?: string;
}

export interface GhStatusInput {
  /** `github.com` or the connection's own host. */
  host: string;
  /** The strIDEterm connection's login, when it is known. */
  connectionLogin?: string;
  refresh?: boolean;
}

export interface GhStatusDeps {
  run: GhRunner;
  platform?: string;
  now?: () => number;
}

/**
 * Probes `gh`, once per host for ~30 s. The probe has a total budget below the relay's 30 s request limit:
 * version, then the account the CLI is signed in as, then (only when that failed) whether it is signed in at all.
 */
export function createGhStatusProbe(deps: GhStatusDeps) {
  const platform = deps.platform ?? process.platform;
  const now = deps.now ?? Date.now;
  const cache = new Map<string, GhFacts>();
  const inFlight = new Map<string, Promise<GhFacts>>();
  let probeSeq = 0;

  async function probe(host: string): Promise<GhFacts> {
    const facts = await probeOnce(host);
    if (facts.reason === "check-failed")
      log.warn("gh check failed", { host, version: facts.version, detail: facts.detail });
    return facts;
  }

  async function probeOnce(host: string): Promise<GhFacts> {
    const started = now();
    const left = (limit: number) => Math.max(1_000, Math.min(limit, GH_STATUS_BUDGET_MS - (now() - started)));
    const version = await deps.run(["--version"], { timeoutMs: left(GH_VERSION_TIMEOUT_MS) });
    if (version.spawnError === "ENOENT") return { at: now(), reason: "missing" };
    if (version.spawnError)
      return {
        at: now(),
        reason: "check-failed",
        detail: `The GitHub CLI could not be started (${version.spawnError}).`,
      };
    const parsed = parseGhVersion(version.stdout);
    if (version.killed || version.exitCode !== 0 || !parsed) {
      return {
        at: now(),
        reason: "check-failed",
        detail: version.killed
          ? "gh did not answer in time."
          : firstLine(version.stderr || version.stdout) || "gh failed.",
      };
    }
    if (compareSemver(parsed, GH_CLI_MIN_VERSION) < 0) return { at: now(), reason: "too-old", version: parsed };
    const user = await deps.run(["api", "user", "--hostname", host, "--jq", ".login"], {
      timeoutMs: left(GH_USER_TIMEOUT_MS),
    });
    const login = user.stdout.trim();
    if (user.exitCode === 0 && /^[A-Za-z0-9][A-Za-z0-9-]*(?:\[bot\])?$/.test(login))
      return { at: now(), reason: "ok", version: parsed, login };
    if (user.killed)
      return { at: now(), reason: "check-failed", version: parsed, detail: "gh did not answer in time." };
    const auth = await deps.run(["auth", "status", "--hostname", host], { timeoutMs: left(GH_AUTH_TIMEOUT_MS) });
    if (auth.killed)
      return { at: now(), reason: "check-failed", version: parsed, detail: "gh did not answer in time." };
    if (auth.exitCode !== 0 && /not logged in|no accounts|gh auth login/i.test(`${auth.stderr}\n${auth.stdout}`))
      return { at: now(), reason: "not-logged-in", version: parsed };
    return {
      at: now(),
      reason: "check-failed",
      version: parsed,
      detail: firstLine(user.stderr || auth.stderr || auth.stdout) || "gh could not read the signed-in account.",
    };
  }

  return async function status({ host, connectionLogin, refresh }: GhStatusInput): Promise<GitHubCliStatus> {
    const key = host.toLowerCase();
    const base = { platform, host, minVersion: GH_CLI_MIN_VERSION, ...(connectionLogin ? { connectionLogin } : {}) };
    if (key !== "github.com") return { ...base, ok: false, reason: "unsupported-host" };
    let facts = refresh ? undefined : cache.get(key);
    if (!facts || now() - facts.at > GH_STATUS_CACHE_MS) {
      let pending = inFlight.get(key);
      if (!pending || refresh) {
        const seq = (probeSeq += 1);
        pending = probe(key)
          .then((result) => ({ ...result, seq }))
          .finally(() => {
            if (inFlight.get(key) === pending) inFlight.delete(key);
          });
        inFlight.set(key, pending);
      }
      facts = await pending;
      const stored = cache.get(key);
      if (!stored || (stored.seq ?? 0) <= (facts.seq ?? 0)) cache.set(key, facts);
    }
    let reason: GitHubCliReason = facts.reason;
    if (
      reason === "ok" &&
      connectionLogin &&
      facts.login &&
      facts.login.toLowerCase() !== connectionLogin.toLowerCase()
    )
      reason = "wrong-account";
    return {
      ...base,
      ok: reason === "ok",
      reason,
      ...(facts.version ? { version: facts.version } : {}),
      ...(facts.login ? { ghLogin: facts.login } : {}),
      ...(facts.detail ? { detail: facts.detail } : {}),
    };
  };
}

/** The alt text `gh` reads after `#`: the original file name without `#`, line breaks or control characters. */
export function sanitizeAttachmentAlt(name: string): string {
  const base = name.replace(/^.*[\\/]/, "");
  const alt = base

    .replace(/[\u0000-\u001f\u007f\u2028\u2029#]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
  return alt || "attachment";
}

export interface GhUploadFile {
  /** The name the user's file had; only its sanitized form reaches `gh`, as alt text. */
  name: string;
  type: GitHubAttachmentType;
  bytes: Uint8Array;
}

export interface GhUploadInput {
  host: string;
  repository: string;
  issueNumber: number;
  files: GhUploadFile[];
  /** Called before each file with its index, and after it with the files finished so far. */
  onProgress?: (index: number, results: GitHubAttachmentFileResult[]) => Promise<void> | void;
}

export interface GhUploadDeps {
  run: GhRunner;
  tmpdir?: () => string;
  timeoutMs?: number;
}

/**
 * Uploads the files one `gh issue edit --attach` at a time, so every file gets an exact result and only the
 * failed ones need a retry. Each file is copied into a private temp directory under a generated name
 * (`attachment-1.png`), because a user's file name may contain `#`, which `gh` reads as the start of the alt
 * text; `gh` runs inside that directory and sees `./attachment-1.png#<alt>`. The directory is always removed.
 *
 * A killed process (timeout) is `uncertain`, not `failed`: `gh` may already have uploaded the file and edited the
 * issue.
 */
export async function uploadAttachmentsWithGh(
  deps: GhUploadDeps,
  input: GhUploadInput,
): Promise<GitHubAttachmentFileResult[]> {
  const results: GitHubAttachmentFileResult[] = [];
  // `mkdtemp` creates the directory with mode 0700 on POSIX; on Windows it lives in the user's own temp folder.
  const directory = await mkdtemp(path.join((deps.tmpdir ?? os.tmpdir)(), "strideterm-gh-attach-"));
  try {
    for (const [index, file] of input.files.entries()) {
      await input.onProgress?.(index, results);
      const stored = `attachment-${index + 1}.${githubAttachmentTypeInfo[file.type].extension}`;
      try {
        await writeFile(path.join(directory, stored), file.bytes, { mode: 0o600 });
      } catch (cause) {
        log.warn("attachment could not be staged", {
          error: redactGhOutput(String((cause as Error)?.message ?? cause)),
        });
        results.push({ name: file.name, state: "failed", message: "The file could not be prepared for upload." });
        continue;
      }
      const run = await deps.run(
        [
          "issue",
          "edit",
          String(input.issueNumber),
          "--repo",
          `${input.host}/${input.repository}`,
          "--attach",
          `./${stored}#${sanitizeAttachmentAlt(file.name)}`,
        ],
        { timeoutMs: deps.timeoutMs ?? ghUploadTimeoutMs(file.bytes.length), cwd: directory },
      );
      if (run.exitCode === 0 && !run.killed) {
        results.push({ name: file.name, state: "uploaded" });
      } else if (run.killed) {
        log.warn("gh attachment upload did not finish", { repository: input.repository, issue: input.issueNumber });
        results.push({
          name: file.name,
          state: "uncertain",
          message: "gh did not finish in time. Check the issue on GitHub before retrying.",
        });
      } else {
        const message =
          run.spawnError === "ENOENT"
            ? "The GitHub CLI is not installed."
            : run.spawnError
              ? `The GitHub CLI could not be started (${run.spawnError}).`
              : firstLine(run.stderr || run.stdout) || "gh could not upload the file.";
        log.warn("gh attachment upload failed", {
          repository: input.repository,
          issue: input.issueNumber,
          exitCode: run.exitCode,
          message,
        });
        results.push({ name: file.name, state: "failed", message });
      }
      await input.onProgress?.(index + 1, results);
    }
    return results;
  } finally {
    await rm(directory, { recursive: true, force: true }).catch((cause: unknown) => {
      log.warn("attachment staging directory could not be removed", {
        error: redactGhOutput(String((cause as Error)?.message ?? cause)),
      });
    });
  }
}
