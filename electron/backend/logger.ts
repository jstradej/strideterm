/// <reference types="node" />
import path from "node:path";
import os from "node:os";
import { mkdirSync } from "node:fs";
import winston from "winston";
import { APP_CONFIG } from "../../config/app-config.js";
import { operationContextStorage } from "./effect/operation-context.js";

// In a Vitest worker we deliberately redirect to a per-process temp dir so
// running `npm run test:backend` doesn't append `ws1:p1` / `workspace-a` /
// `wrong-secret` / `/tmp/test` lines to the user's production
// ~/.strideterm/logs/strideterm.log. Without this, every test run pollutes
// real diagnostic output — and because file paths live for the lifetime of
// the singleton logger, setLogDir() called later can't unspoil writes that
// already happened during module import.
//
// Vitest sets process.env.VITEST="true" in workers; we also honour an
// explicit STRIDETERM_LOG_DIR override for any other "don't write to ~"
// scenario (CI without a real home, sandbox runs, etc).
function defaultLogDir(): string {
  if (process.env.STRIDETERM_LOG_DIR) return process.env.STRIDETERM_LOG_DIR;
  if (process.env.VITEST === "true" || process.env.NODE_ENV === "test") {
    return path.join(os.tmpdir(), `strideterm-test-logs-${process.pid}`);
  }
  return path.join(os.homedir(), ".strideterm", "logs");
}

let LOG_DIR = defaultLogDir();

/**
 * Override the log directory. Must be called before initLogger().
 */
export function setLogDir(dir: string): void {
  LOG_DIR = dir;
}

/** Current log directory (after any setLogDir override). */
export function getLogDir(): string {
  return LOG_DIR;
}

// Winston uses syslog-adjacent levels by default. We define custom levels
// matching the familiar ERROR / WARN / INFO / DEBUG / TRACE hierarchy.
const CUSTOM_LEVELS = {
  levels: {
    error: 0,
    warn: 1,
    info: 2,
    debug: 3,
    trace: 4,
  },
};

type LogLevelName = keyof typeof CUSTOM_LEVELS.levels;
const LOG_METHODS = Object.keys(CUSTOM_LEVELS.levels) as LogLevelName[];

// Local time WITH its UTC offset (`ZZ`): during the 2026-10-05 mobile incident the desktop log (local)
// and the cloud/relay logs (UTC) could not be lined up without guessing the machine's zone.
const TIMESTAMP_FORMAT = winston.format.timestamp({ format: "YYYY-MM-DD HH:mm:ss.SSS ZZ" });

// ---------------------------------------------------------------------------
// Token redaction
// ---------------------------------------------------------------------------
// strideterm carries a handful of high-value secrets through error paths
// (Azure PAT, GitHub PAT, Telegram bot token, remote-access token, SSH
// passphrases, and — since the passwordless sign-in — a one-time `oobCode`
// and the claim secret that collects it). When an outbound HTTP call fails
// the URL or Authorization header can land in the log. We strip those patterns before winston ever
// sees the structured payload so a leaked log directory doesn't double as
// a credential dump.
//
// The patterns are deliberately broad — we'd rather over-redact a stray
// "token=..." in user content than under-redact a real secret. Bot tokens
// in URL paths (`/bot<token>/`, used by Telegram) and bearer tokens in
// Authorization headers are the highest-priority cases.
const REDACTED = "[REDACTED]";
const TOKEN_PATTERNS: Array<[RegExp, string]> = [
  // Telegram: https://api.telegram.org/bot<digits>:<token>/method
  [/(\/bot)\d{6,}:[A-Za-z0-9_-]{20,}/g, `$1${REDACTED}`],
  // Authorization: Bearer <token>  /  authorization: bearer <token>
  [/(authorization\s*[:=]\s*"?\s*bearer\s+)[^\s",}\]]+/gi, `$1${REDACTED}`],
  [/(\bbearer\s+)[A-Za-z0-9._\-+/=]{16,}/gi, `$1${REDACTED}`],
  // Embedded URL credentials, including username-only auth. Git command errors and audit rows can
  // contain the remote URL verbatim.
  // The scheme is bounded: an unbounded one is retried from every letter of a long run (quadratic).
  [/([a-z][a-z\d+.-]{0,31}:\/\/)[^/\s?#"<>]+@/gi, `$1${REDACTED}@`],
  // Azure PAT / generic ?token=... or &pat=... query strings.
  //
  // `auth` and `key` are here because of the mobile Firebase REST client: the RTDB REST API takes
  // the caller's ID TOKEN as `?auth=<jwt>` and the Auth endpoints take the web API key as
  // `?key=<key>` (mobile-firebase-config.ts's rtdbUrl/secureTokenUrl). Undici surfaces the full
  // request URL in several of its error messages, so without these two names a single failed fetch
  // put a live Firebase credential in the log — review 2 §"Logy a diagnostika".
  [
    /([?&](?:token|pat|access_token|api[_-]?key|subscription[_-]?key|auth|key|code|state|client_secret|returnCode)=)[^&\s"']+/gi,
    `$1${REDACTED}`,
  ],
  [/(\bOcp-Apim-Subscription-Key\s*[:=]\s*["']?)[^\s,"'}]+/gi, `$1${REDACTED}`],
  // Browser bootstrap tickets are short-lived bearer credentials. The encoded form covers a ticket
  // nested in a URL that has itself been percent-encoded (for example, inside a redirect URL).
  [/([?&]ticket=)[^&\s"']+/gi, `$1${REDACTED}`],
  [/((?:%3f|%26)ticket%3d)[^&\s"'%]+/gi, `$1${REDACTED}`],
  // Only redact the application's session cookie; preserve neighboring cookies and similarly named
  // public cookies in header dumps.
  [/((?:^|[;,\s"])strideterm_session\s*=\s*)[^;,\s"']+/gim, `$1${REDACTED}`],
  // Basic credentials are often logged as a serialized Authorization header. Match only the
  // base64 credential so trailing punctuation and control delimiters remain intact.
  [/((?:\bauthorization\\?"?\s*[:=]\s*\\?"?\s*)basic\s+)[A-Za-z0-9+/]+={0,2}/gi, `$1${REDACTED}`],
  // THE PASSWORDLESS SIGN-IN'S OWN THREE. `oobCode` is a bearer credential for somebody's account
  // for as long as the identity service honours it; `claimSecret` is what authorises collecting one
  // from the broker; and `continueUrl` is where the FIRST of those hides when the whole link is
  // logged — Firebase's action-handler URL carries our URL inside it, percent-encoded, so a rule that
  // only looked for a bare `oobCode=` would miss the nested copy entirely. The value is taken whole,
  // which is why the nested case is covered by dropping the `continueUrl` value rather than by trying
  // to decode it.
  [/([?&](?:oobCode|claimSecret|claimSecretHash|continueUrl)=)[^&\s"']+/gi, `$1${REDACTED}`],
  // The same three after ONE round of percent-encoding, which is the shape they take inside a
  // `continueUrl` and inside anything that logged a URL it had already encoded.
  [/((?:oobCode|claimSecret|claimSecretHash)%3D)[^&\s"'%]+/gi, `$1${REDACTED}`],
  // JSON-style: "token":"...",  "pat":"...",  "password":"...", "secret":"..."
  [
    /("(?:token|ticket|pat|access[_-]?token|api[_-]?key|subscription[_-]?key|subscriptionKey|password|client[_-]?certificate[_-]?password|passphrase|secret|secretHash|botToken|idToken|refreshToken|refresh_token|id_token|strideterm_session|oobCode|claimSecret|claimSecretHash|continueUrl|link|client_secret|clientSecret|returnCode)"\s*:\s*")[^"]+/gi,
    `$1${REDACTED}`,
  ],
];

// Firebase ID and App Check tokens can occur anywhere in a log message, even without a field name.
// Match whole runs of token characters and dots, starting only where a run starts, and look inside. A
// pattern anchored on `eyJ` would rescan up to 4096 characters at every adjacent `eyJ` prefix.
const TOKEN_RUN = /(?<![\w.-])[\w.-]+/g;
const JWT_HEADER_START = /\beyJ/g;
const JWT_HEADER_MIN = 11;
const JWT_HEADER_MAX = 4099;

function redactJwts(run: string): string {
  const parts = run.split(".");
  for (let i = 0; i + 2 < parts.length; i++) {
    if (parts[i + 1].length < 8 || !parts[i + 2]) continue;
    JWT_HEADER_START.lastIndex = Math.max(0, parts[i].length - JWT_HEADER_MAX);
    const start = JWT_HEADER_START.exec(parts[i])?.index;
    if (start === undefined || parts[i].length - start < JWT_HEADER_MIN) continue;
    parts.splice(i, 3, parts[i].slice(0, start) + REDACTED);
  }
  return parts.join(".");
}

/**
 * Strip known secret shapes (bearer tokens, sensitive query params, session
 * cookies, authorization credentials, JSON password/secret fields, Telegram
 * bot tokens) from a string.
 *
 * Every log line goes through this automatically via PRINT_FORMAT, so callers
 * never need to pre-redact before logging. It is exported for the cases that
 * PERSIST a string somewhere other than the log — today the permission-approval
 * audit log, whose summaries are derived from a tool's own arguments and can
 * therefore contain a token the user pasted into a shell command.
 */
export function redactSecrets(value: string): string {
  let result = value;
  for (const [pattern, replacement] of TOKEN_PATTERNS) {
    result = result.replace(pattern, replacement);
  }
  return result.includes("eyJ") ? result.replace(TOKEN_RUN, redactJwts) : result;
}

const PRINT_FORMAT = winston.format.printf(({ timestamp, level, label, message, ...rest }) => {
  const tag = label ? `[${label}]` : "";
  const safeMessage = typeof message === "string" ? redactSecrets(message) : String(message);
  const extra = Object.keys(rest).length ? ` ${redactSecrets(JSON.stringify(rest))}` : "";
  return `${timestamp} ${level.toUpperCase().padEnd(5)} ${tag} ${safeMessage}${extra}`;
});

// Historical alias used by logger-redaction.test.ts, kept so that test keeps
// reading as "this is the internal of the log format" rather than a public API.
export const __redactSecretsForTesting = redactSecrets;

type LogMethod = (message: string, meta?: Record<string, unknown>) => void;

export interface Logger {
  error: LogMethod;
  warn: LogMethod;
  info: LogMethod;
  debug: LogMethod;
  trace: LogMethod;
}

interface LogConfig {
  level: string;
  maxSizeMb: number;
  maxFiles: number;
}

let logger: winston.Logger | null = null;
// Flipped by shutdownLogger() so late callers (PTY exit/data events that fire
// after we've ended winston's transports) silently drop their log entries
// instead of crashing the process with "write after end" NodeError.
let loggerClosed = false;

function resolveConfig(overrides: Partial<LogConfig> = {}): LogConfig {
  const cfg = (APP_CONFIG.logging || {}) as Partial<LogConfig>;
  return {
    level: overrides.level || cfg.level || "warn",
    maxSizeMb: overrides.maxSizeMb ?? cfg.maxSizeMb ?? 5,
    maxFiles: overrides.maxFiles ?? cfg.maxFiles ?? 3,
  };
}

function ensureLogDir(): void {
  try {
    mkdirSync(LOG_DIR, { recursive: true });
  } catch {
    // Best-effort — if mkdir fails, winston will error on first write
  }
}

function createWinstonLogger({ level, maxSizeMb, maxFiles }: LogConfig): winston.Logger {
  ensureLogDir();

  const instance = winston.createLogger({
    levels: CUSTOM_LEVELS.levels,
    level,
    format: winston.format.combine(TIMESTAMP_FORMAT, PRINT_FORMAT),
    transports: [
      new winston.transports.File({
        filename: path.join(LOG_DIR, "strideterm.log"),
        maxsize: maxSizeMb * 1024 * 1024,
        maxFiles,
        // tailable: true would rename strideterm.log → strideterm1.log on every
        // rotation, but Windows blocks renaming a file that still has an open
        // handle (winston's own writer). winston then retries forever via
        // fs.rename + suppressedCallback, which on a busy dev session burned
        // ~1.4 % CPU constantly in the libuv thread pool. With tailable off
        // winston rotates forward (new chunk lands in strideterm1.log, old
        // strideterm.log stays put), so the active file handle never needs to
        // move.
        tailable: false,
      }),
      new winston.transports.File({
        filename: path.join(LOG_DIR, "strideterm-error.log"),
        level: "error",
        maxsize: 2 * 1024 * 1024,
        maxFiles: 2,
        tailable: true,
      }),
    ],
  });

  // In dev mode also log to console (respects the same level). Tests get
  // suppressed regardless — vitest reporters interleave their own output and
  // raw winston lines just add noise.
  const isTest = process.env.VITEST === "true" || process.env.NODE_ENV === "test";
  if (!isTest && process.env.NODE_ENV !== "production" && !process.env.STRIDETERM_NO_CONSOLE_LOG) {
    instance.add(
      new winston.transports.Console({
        format: winston.format.combine(
          winston.format.colorize({
            colors: { error: "red", warn: "yellow", info: "cyan", debug: "grey", trace: "grey" },
          }),
          TIMESTAMP_FORMAT,
          PRINT_FORMAT,
        ),
      }),
    );
  }

  return instance;
}

/**
 * Initialise the singleton logger.
 *
 * Call once at startup (before any getLogger() calls).
 * Reads level/maxSizeMb/maxFiles from APP_CONFIG.logging (with env var
 * overrides) and applies any explicit `overrides` on top.
 */
export function initLogger(overrides: Partial<LogConfig> = {}): winston.Logger {
  const config = resolveConfig(overrides);
  logger = createWinstonLogger(config);
  return logger;
}

/**
 * Re-initialise the logger with new settings (e.g. after loading persisted
 * user settings from the store).  Child loggers obtained via getLogger()
 * are proxies — they automatically pick up the new instance.
 */
export function reconfigureLogger(overrides: Partial<LogConfig> = {}): winston.Logger {
  const config = resolveConfig(overrides);
  if (!logger) {
    return initLogger(overrides);
  }
  // Close old transports and create a fresh instance
  logger.close();
  logger = createWinstonLogger(config);
  return logger;
}

/**
 * Returns a proxy logger tagged with the given module label.
 *
 * The proxy delegates every call to the current singleton, so it survives
 * reconfigureLogger() without going stale.
 *
 * Usage:
 *   import { getLogger } from "./logger.js";
 *   const log = getLogger("runtime");
 *   log.trace("some detail");
 *   log.error("something broke", { err: error.message });
 */
export function getLogger(label: string): Logger {
  if (!logger) {
    // Lazy-init with defaults if initLogger wasn't called yet (e.g. tests)
    initLogger();
  }
  const proxy = {} as Logger;
  for (const method of LOG_METHODS) {
    proxy[method] = (message, meta) => {
      if (loggerClosed) return;
      const ctx = operationContextStorage.getStore();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: winston logger method dispatch via string key; logger is hot path called from all layers
      (logger! as any)[method](message, { ...ctx, ...(meta || {}), label });
    };
  }
  return proxy;
}

/**
 * Change the runtime log level without restart.
 */
export function setLogLevel(level: string): void {
  if (logger && CUSTOM_LEVELS.levels[level as LogLevelName] !== undefined) {
    logger.level = level;
  }
}

/**
 * Flush and close transports (call on app shutdown).
 */
export async function shutdownLogger(): Promise<void> {
  if (!logger) return;
  // Set the gate before calling end(): any log emitted on this microtask or
  // later (PTY exit/data events ride a synchronous emit chain that may run
  // after we've called end() but before "finish" fires) becomes a no-op.
  loggerClosed = true;
  return new Promise((resolve) => {
    logger!.on("finish", resolve);
    logger!.end();
  });
}

/**
 * Create a dedicated audit logger writing to its own file at always-info
 * level. Independent of the main logger's user-configurable level so a
 * forensic trail is always captured for security-relevant events.
 *
 * Reuses the same token-redaction format as the main logger.
 */
export function createAuditLogger(name: string): { info: LogMethod; warn: LogMethod; close: () => void } {
  ensureLogDir();
  const filename = path.join(LOG_DIR, `${name}.log`);
  const instance = winston.createLogger({
    levels: CUSTOM_LEVELS.levels,
    level: "info",
    format: winston.format.combine(TIMESTAMP_FORMAT, PRINT_FORMAT),
    transports: [
      new winston.transports.File({
        filename,
        maxsize: 5 * 1024 * 1024,
        maxFiles: 5,
        tailable: true,
      }),
    ],
  });
  return {
    info: (message, meta) => instance.info(message, { ...(meta || {}), label: name }),
    warn: (message, meta) => instance.warn(message, { ...(meta || {}), label: name }),
    close: () => instance.close(),
  };
}
