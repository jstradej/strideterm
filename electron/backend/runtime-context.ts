import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";
import type { AppState, WorkspaceState } from "../shared/types/state.js";
import type { SshTestPtySpawn } from "./session-manager.js";
import type { RelayOriginStarter } from "./mobile/mobile-relay-manager.js";
import type { AgentUsage } from "../shared/agent-usage.js";
import type { AppDistribution } from "../shared/app-distribution.js";
import type { checkRemoteOrigin } from "./runtime.js";
import type { createSshMcpBroker } from "./ssh/ssh-mcp-broker.js";
import type { createReviewGitBroker } from "./review-git/broker.js";
import { isProviderInboxKind } from "../shared/review-providers.js";

const require = createRequire(import.meta.url);

// Walk up from this file to the nearest package.json. The relative depth differs
// between the TS source (electron/backend/) and the compiled output
// (dist-electron/electron/backend/), so a fixed "../../package.json" only works
// in one of those layouts.
function resolvePackageJsonPath(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  while (true) {
    const candidate = path.join(dir, "package.json");
    if (existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error("Could not locate package.json from runtime.ts");
    dir = parent;
  }
}

export const { version: packageVersion = "0.0.0" } = require(resolvePackageJsonPath());

export const reviewBridgeCliPath = fileURLToPath(new URL("./review-bridge-cli.js", import.meta.url));

export function assertProfileExists(state: AppState, profileId: string): void {
  if (!profileId || !(state.profiles || []).some((profile) => profile.id === profileId)) {
    throw new Error("Profile not found");
  }
}

export function assertContainedPath(root: string, candidate: string): string {
  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(candidate);
  const relative = path.relative(resolvedRoot, resolved);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error("Path is outside the managed directory");
  }
  return resolved;
}

export interface RuntimeDependencies {
  onSystemResume?: (listener: () => void) => () => void;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  createStore?: (...args: any[]) => any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  createCredentialStore?: (...args: any[]) => any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  createAzureReviewStore?: (...args: any[]) => any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  createReviewBridgeStore?: (...args: any[]) => any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  SessionManager?: new (...args: any[]) => any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  SshManager?: new (...args: any[]) => any;
  sshTestPtySpawn?: SshTestPtySpawn;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  DockerManager?: new (...args: any[]) => any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  GitManager?: new (...args: any[]) => any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  CloudflareTunnelManager?: new (...args: any[]) => any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  AzureDevOpsManager?: new (...args: any[]) => any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  GitHubManager?: new (...args: any[]) => any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  GitLabManager?: new (...args: any[]) => any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  MobileManager?: new (...args: any[]) => any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  createMobileFirebaseTransport?: (...args: any[]) => any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  createPluginManager?: (...args: any[]) => any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  execFileText?: (...args: any[]) => any;
  /**
   * Starts the managed relay's loopback-only internal origin.
   *
   * Injected rather than imported so this module never pulls in remote-server.ts (which would be a
   * cycle), and so a build that has not wired one simply HAS no relay: without this dependency the
   * relay manager is not constructed at all, whatever the setting says.
   */
  startRelayOrigin?: RelayOriginStarter;
  rmPath?: (dirPath: string) => Promise<void>;
  /** Test seam: the quota reading of the default sign-ins, so a test never probes a real CLI. */
  readAccountUsage?: (forceRefresh?: boolean) => Promise<AgentUsage[]>;
  checkRemoteOrigin?: typeof checkRemoteOrigin;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  getTerminalEnvironment?: (...args: any[]) => any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  safeStorage?: any;

  /** Test seam: the OS whose command line an agent's first message has to survive. */
  agentPromptPlatform?: NodeJS.Platform;

  /** Enables local desktop-only, per-panel Built-in SSH MCP launches. */
  enableAgentSshMcp?: boolean;
  /** Test seams for the agent sandbox: the OS to probe, how commands run, how a registry is fetched, where the gateway socket goes. */
  sandbox?: {
    platform?: NodeJS.Platform;
    run?: import("./sandbox/sandbox-environment.js").CommandRunner;
    fetchImpl?: typeof fetch;
    tmpDir?: string;
  };
  /** Enables the per-workspace internal MCP (task creation and status) for Claude Code / Codex terminals. */
  enableInternalMcp?: boolean;
  /** How long an internal-MCP task start waits for the Worker's freshly spawned agent to stop drawing. */
  taskAgentReadiness?: { quietMs: number; timeoutMs: number };
  /** Which build is running — detected by main.ts, which can ask Electron (this module cannot). */
  distribution?: AppDistribution;
  getUiPackageDescriptor?: () => Promise<{ schemaVersion: 1; manifestPath: string; manifestSha256: string } | null>;
  createSshMcpBroker?: typeof createSshMcpBroker;
  createReviewGitBroker?: typeof createReviewGitBroker;

  fetchImpl?: typeof fetch;

  /**
   * Returns a PNG buffer of the current Electron window. Wired in main.ts via
   * `mainWindow.webContents.capturePage().toPNG()`. Optional — Telegram
   * `📸 Screenshot` falls back to an error message if not provided (e.g. in
   * the headless remote-only build or in tests). Workspace-targeted captures
   * just call activateWorkspace before invoking this.
   */
  captureMainWindowPng?: (windowId?: string) => Promise<Buffer>;

  /**
   * Ensure a desktop window exists for `profileId`, returning its `windowId`.
   * Implementation contract (see main.ts):
   *  - If a window already owns the profile, focus it and return its id.
   *  - Otherwise create a new window slot for the profile, spawn its
   *    BrowserWindow, wait for the renderer to finish loading, and return
   *    the new id.
   *
   * Used by Telegram command dispatch so a click on a notification for a
   * profile that isn't currently open just-works instead of erroring out.
   * Returns null when window creation fails (e.g. headless / test runtime
   * without the Electron dep injected) — callers fall back to the legacy
   * "abort with chat error" path.
   */
  ensureWindowForProfile?: (profileId: string) => Promise<string | null>;
}

/** Workspaces that can host the internal MCP: never provider inboxes, tasks or Docker workspaces. */
export function internalMcpWorkspaceSupported(
  workspace: Pick<WorkspaceState, "kind" | "review" | "quickfix">,
): boolean {
  return (
    !["docker", "task", "automation"].includes(String(workspace.kind)) &&
    !isProviderInboxKind(workspace.kind) &&
    ((!workspace.review && !workspace.quickfix) || workspace.kind === "terminal")
  );
}

export function jiraMcpWorkspaceSupported(workspace: Pick<WorkspaceState, "kind" | "review" | "quickfix">): boolean {
  return (
    workspace.kind !== "docker" &&
    !isProviderInboxKind(workspace.kind) &&
    ((!workspace.review && !workspace.quickfix) || workspace.kind === "terminal" || workspace.kind === "task")
  );
}

/** Same hosts as the Jira tools: a quick-fix or review workspace qualifies only as a terminal (or task). */
export function githubMcpWorkspaceSupported(workspace: Pick<WorkspaceState, "kind" | "review" | "quickfix">): boolean {
  return jiraMcpWorkspaceSupported(workspace);
}
