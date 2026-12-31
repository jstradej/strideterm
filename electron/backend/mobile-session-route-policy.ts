/**
 * What a session minted from a mobile ticket may call on the remote API.
 *
 * The phone's profile allowlist is enforced when the ticket is issued, when a
 * profile is activated and when a terminal is read — and, before this module,
 * nowhere else: every route in `API_ROUTES` ran for a mobile cookie exactly as
 * it does for the master token. This is the ONE place that closes that, called
 * from `handleHttpRequest` before the slot-aware dispatch and `API_ROUTES`.
 *
 * Two layers, both pure:
 *  1. a route that is never available to a mobile session (global security
 *     posture: tokens, tunnels, hook installation, profiles, credentials, Docker shells);
 *  2. for every other route, a blanket guard over the targets the body names —
 *     a workspace, project, session, connection or profile that EXISTS must
 *     belong to the session's profile. An id that does not exist is allowed:
 *     the renderer generates the id of a new workspace on the client, so the
 *     creation flow arrives with ids the state has never seen, and there is
 *     nothing to protect behind an id that names nothing.
 *
 * `MOBILE_ROUTE_CLASSIFICATION` in the test pins that every `"/api/..."` literal
 * in `remote-server.ts` is classified, so a new route has to be placed here on
 * purpose rather than inheriting "guarded" by default.
 */

import { z } from "zod";

export type MobileRouteDenyReason = "route-not-available-to-mobile" | "target-outside-profile" | "capability-missing";

export type MobileRouteDecision = { allow: true } | { allow: false; reason: MobileRouteDenyReason; detail?: string };

/** How a route is treated for a mobile session. */
export type MobileRouteClass = "deny" | "own-check" | "guarded";

/** Exact routes that are never available. */
export const MOBILE_DENIED_ROUTES: ReadonlySet<string> = new Set([
  // Writes the personal identity into the persisted connection; a phone may verify, not change it.
  "/api/jira/own-identity/set",
  "/api/azure/save-connection",
  "/api/azure/delete-connection",
  "/api/azure/verify-connection",
  "/api/github/save-connection",
  "/api/github/delete-connection",
  "/api/github/verify-connection",
  "/api/gitlab/save-connection",
  "/api/gitlab/delete-connection",
  "/api/gitlab/verify-connection",
  "/api/session/activate",
  "/api/session/activate-in-window",
  // A phone uploads attachments through /api/mobile/attachments with the phone limits. These routes carry the
  // desktop ones. A phone reads a workspace file, an attachment under .strideterm/attachments included, through the
  // guarded and audited /api/file/read-chunk instead.
  "/api/attachment/upload/begin",
  "/api/attachment/upload/chunk",
  "/api/attachment/upload/finish",
  "/api/attachment/upload/cancel",
  "/api/attachment/read",
]);

/** Deny these families by default. Only explicit read routes and named grants can opt in. */
export const MOBILE_DENIED_PREFIXES: readonly string[] = [
  "/api/remote/token/",
  "/api/tunnel/",
  "/api/telegram/",
  "/api/profile/",
  "/api/claude-hook/",
  "/api/gemini-hook/",
  "/api/codex-hook/",
  "/api/copilot-hook/",
  "/api/opencode-hook/",
  // Docker is host-wide. Only reads and start/stop/restart are exposed.
  "/api/docker/",
];

/** The docker routes that only look, carved out of the `/api/docker/` family. */
export const MOBILE_DOCKER_READ_ROUTES: ReadonlySet<string> = new Set([
  "/api/docker/refresh",
  "/api/docker/detail",
  "/api/docker/inspect",
  "/api/docker/top",
  "/api/docker/stats",
  "/api/docker/image/inspect",
  "/api/docker/volume/inspect",
  "/api/docker/network/inspect",
  "/api/docker/system/df",
  "/api/docker/volume/list",
  "/api/docker/volume/read",
  "/api/docker/logs/open",
  "/api/docker/logs/update",
  "/api/docker/logs/close",
]);

/**
 * Routes that carry their own authorization and must not be second-guessed by
 * the body guard (they read the session, not a target named in the body).
 */
export const MOBILE_OWN_CHECK_ROUTES: ReadonlySet<string> = new Set([
  "/api/ssh/capabilities",
  "/api/state",
  "/api/approvals/audit-log",
  "/api/approvals/audit-log/stats",
  "/api/mobile/session/bootstrap",
  "/api/mobile/attachments",
  "/api/attachment/list",
  "/api/attachment/delete",
  "/api/jira/connections",
  "/api/jira/polling/nudge",
  "/api/jira/my-issues",
]);

/**
 * The only `/api/...` routes answered for a method OTHER than POST.
 *
 * The mobile gate (`evaluateMobileSessionRequest`) runs for POST only, so a
 * route that answers a GET/PUT/DELETE is never judged by it. Today these three
 * are the whole list, and each is `own-check`: it reads the session (its
 * profile, or the master token's unbound view) and never a target named in a
 * body. A new non-POST handler must either go behind the gate or be added here
 * and classified on purpose — `mobile-session-route-policy.test.ts` reads
 * `remote-server.ts` and fails otherwise.
 */
export const MOBILE_NON_POST_ROUTES: ReadonlySet<string> = new Set([
  "/api/state",
  "/api/approvals/audit-log",
  "/api/approvals/audit-log/stats",
]);

/**
 * The slim-core detail resources (`DETAIL_ROUTES` in `remote-server.ts`): the
 * other non-POST API routes. They are GET-only and ALSO skip the gate, but are
 * not `own-check` in the table above — the DETAIL_ROUTES branch authorizes the
 * resource itself (`resourceProfileAuthorized` against the session's profile)
 * before it builds anything. The test pins both the list and that check.
 */
export const MOBILE_GET_DETAIL_ROUTES: ReadonlySet<string> = new Set([
  "/api/git/workspace-detail",
  "/api/docker/detail",
  "/api/azure/inbox",
  "/api/github/inbox",
  "/api/azure/pull-request-detail",
  "/api/github/pull-request-detail",
  "/api/gitea/inbox",
  "/api/gitea/pull-request-detail",
  "/api/gitlab/inbox",
  "/api/gitlab/pull-request-detail",
  // Authorised by prKey + the session's profile like the PR detail; the log is read on demand, never in the payload.
  "/api/gitlab/job-log",
  "/api/review-bridge/pull-request",
  "/api/review-bridge/agent-prompts",
]);

/**
 * Probe routes: classified `guarded`, yet their body names no workspace,
 * session, connection or profile — only a path or a command — so the body guard
 * has nothing to check and a mobile session may point them at ANY path on the
 * desktop. That is accepted, and named here so it is not inherited silently.
 *
 * What a phone learns through them, and nothing more:
 *  - `/api/fs/probe-directory` — the path echoed back, whether it is a git
 *    repository, and the paths of git repositories found up to two directory
 *    levels below it (directory names only, bounded by a read/time budget). A
 *    missing or unreadable directory answers like an empty one.
 *  - `/api/task/check-git-repo` — whether the path is inside a git work tree,
 *    with the reason (`not-a-repo`, `error`) and, on failure, git's stderr.
 *  - `/api/check-command` — whether a command name resolves on PATH
 *    (`where` / `which`), as a boolean.
 * No file contents, no listing of a directory's files.
 *
 * Why it is accepted: creating a workspace from the phone sends a cwd the state
 * has never seen, and the new-workspace dialog probes it first. The browser
 * remote already had the same reach.
 *
 * Rule for the future: any route that reads a path (or runs a command) the body
 * names, without a workspace/profile target the guard can check, must be added
 * here on purpose or be given a target. Never let it inherit "guarded" quietly.
 */
export const MOBILE_PROBE_ROUTES: ReadonlySet<string> = new Set([
  "/api/fs/probe-directory",
  "/api/task/check-git-repo",
  "/api/check-command",
]);

/**
 * `/api/sidebar-notes/installation/*` is classified `guarded` ON PURPOSE and stays available to a phone: the
 * installation's note is shared by every profile, so it is the one thing a profile-confined session reads and
 * writes outside its profile. Their strict bodies name no profile or workspace, so the body guard has nothing
 * to check; remote-server.ts audits each write as `session.note` (operation and byte count, never text).
 */

/**
 * `/api/git/unmerged-worktrees` is classified `guarded` and its body names no target at all: the runtime takes the
 * profile from the viewer and reads only that profile's workspaces, so there is nothing for the guard to check.
 */

/** Routes that need an explicit paired-device grant in addition to profile scoping. */
export const MOBILE_REQUIRED_CAPABILITIES: Readonly<Record<string, string>> = {
  "/api/file/upload": "remote.webSession",
  "/api/file/write": "remote.webSession",
  "/api/file/create-file": "remote.webSession",
  "/api/file/rename": "remote.webSession",
  "/api/file/delete": "remote.webSession",
  "/api/file/git-ignore": "remote.webSession",
  "/api/file/move": "remote.webSession",
  "/api/file/copy": "remote.webSession",
  "/api/ssh-file/download": "remote.webSession",
  "/api/claude-hook/status": "remote.webSession",
  "/api/gemini-hook/status": "remote.webSession",
  "/api/codex-hook/status": "remote.webSession",
  "/api/copilot-hook/status": "remote.webSession",
  "/api/opencode-hook/status": "remote.webSession",
  "/api/docker/action": "remote.webSession",
  "/api/docker/compose-action": "remote.webSession",
  "/api/settings/update": "remote.webSession",
  "/api/file/create-dir": "remote.webSession",
  "/api/jira/ensure-workspace": "remote.webSession",
  // Starts or types into an agent; the session they name is profile-guarded.
  "/api/agent-handoff/start": "remote.webSession",
  "/api/agent-handoff/options": "remote.webSession",
  "/api/agent-usage/read": "status.read",
  "/api/task/update-settings": "task.control",
  "/api/task/reject-verdict": "task.control",
  "/api/task/resend-instruction": "task.control",
  "/api/review/start": "review.start",
  // Starting setup needs the review grant. Its owner can always stop it to clean up.
  "/api/review/agent-prepare": "review.start",
  // Answers the folder-trust question of a review that grant started; the session it names is profile-guarded.
  "/api/review/trust-folder": "review.start",
};

/** Families that carry their own authorization (`/api/mobile/workspaces/*`, `/api/remote-client/*`). */
export const MOBILE_OWN_CHECK_PREFIXES: readonly string[] = ["/api/mobile/workspaces/", "/api/remote-client/"];

export function classifyMobileRoute(pathname: string): MobileRouteClass {
  if (MOBILE_OWN_CHECK_ROUTES.has(pathname) || MOBILE_OWN_CHECK_PREFIXES.some((p) => pathname.startsWith(p))) {
    return "own-check";
  }
  if (MOBILE_DENIED_ROUTES.has(pathname)) return "deny";
  if (MOBILE_DENIED_PREFIXES.some((p) => pathname.startsWith(p))) {
    return MOBILE_DOCKER_READ_ROUTES.has(pathname) || Object.hasOwn(MOBILE_REQUIRED_CAPABILITIES, pathname)
      ? "guarded"
      : "deny";
  }
  return "guarded";
}

export interface MobileRouteInput {
  pathname: string;
  body: Record<string, unknown>;
  /** The profile the session is bound to. */
  profileId: string;
  /** Current paired-device grants. Omitted for route-policy callers without a paired device. */
  capabilities?: readonly string[];
  /** Profile of an EXISTING workspace, or undefined when no workspace has that id. */
  workspaceProfile(workspaceId: string): string | undefined;
  /** Profile of an EXISTING azure/github/gitlab/jira connection, or undefined. */
  connectionProfile(connectionId: string): string | undefined;
}

const WORKSPACE_ID_KEYS = ["workspaceId", "projectId", "parentWorkspaceId"] as const;
const WORKSPACE_ID_LIST_KEYS = ["workspaceIds", "projectIds"] as const;
const SESSION_ID_LIST_KEYS = ["visibleSessionIds"] as const;

function asStrings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

/** Workspace id a terminal session id (`<workspaceId>:<panelId>`) belongs to. */
export function workspaceOfSessionId(sessionId: string): string {
  const cut = sessionId.lastIndexOf(":");
  return cut > 0 ? sessionId.slice(0, cut) : sessionId;
}

export function evaluateMobileRoute(input: MobileRouteInput): MobileRouteDecision {
  const { pathname, body, profileId } = input;
  if (pathname === "/api/settings/update") {
    // Older pairings already persist terminal zoom. Other edits require a live web session grant.
    if (isMobileTerminalFontSizeUpdate(body)) return { allow: true };
    if (!mobileSettingsUpdate.safeParse(body).success) return { allow: false, reason: "route-not-available-to-mobile" };
  }
  if (
    (pathname === "/api/docker/action" || pathname === "/api/docker/compose-action") &&
    body.action !== "start" &&
    body.action !== "stop" &&
    body.action !== "restart"
  ) {
    return { allow: false, reason: "route-not-available-to-mobile" };
  }
  const cls = classifyMobileRoute(pathname);
  if (cls === "own-check") return { allow: true };
  if (cls === "deny") {
    return { allow: false, reason: "route-not-available-to-mobile" };
  }
  const requiredCapability = MOBILE_REQUIRED_CAPABILITIES[pathname];
  if (requiredCapability && !input.capabilities?.includes(requiredCapability)) {
    return { allow: false, reason: "capability-missing", detail: requiredCapability };
  }

  const outside = (kind: string, id: string): MobileRouteDecision => ({
    allow: false,
    reason: "target-outside-profile",
    detail: `${kind} ${id}`,
  });
  const checkWorkspace = (id: string): boolean => {
    const owner = input.workspaceProfile(id);
    return owner === undefined || owner === profileId;
  };

  // Restart can only target an existing workspace. Require exactly the two
  // parts parseSessionId consumes, so the guard and runtime agree on the id.
  if (pathname === "/api/terminal/restart") {
    const id = body.sessionId;
    if (
      typeof id !== "string" ||
      !/^[^:]+:[^:]+$/.test(id) ||
      input.workspaceProfile(workspaceOfSessionId(id)) !== profileId
    ) {
      return outside("session", typeof id === "string" ? id : "");
    }
  }

  for (const key of WORKSPACE_ID_KEYS) {
    const id = body[key];
    if (typeof id === "string" && id && !checkWorkspace(id)) return outside("workspace", id);
  }
  for (const key of ["workspace", "project"] as const) {
    const nested = body[key];
    const id = nested && typeof nested === "object" ? (nested as { id?: unknown }).id : undefined;
    if (typeof id === "string" && id && !checkWorkspace(id)) return outside("workspace", id);
  }
  for (const key of WORKSPACE_ID_LIST_KEYS) {
    for (const id of asStrings(body[key])) if (!checkWorkspace(id)) return outside("workspace", id);
  }
  const sessionIds = [
    ...(typeof body.sessionId === "string" ? [body.sessionId] : []),
    ...SESSION_ID_LIST_KEYS.flatMap((key) => asStrings(body[key])),
  ];
  for (const id of sessionIds) {
    if (id && !checkWorkspace(workspaceOfSessionId(id))) return outside("session", id);
  }
  // GitLab routes: the connection a request names MUST exist and belong to the session's profile. For the other
  // providers an unknown id is allowed (nothing behind it), but a GitLab id that matches no connection is
  // refused, so a lookup gap can never fail open. The connection a prKey names counts as well.
  if (pathname.startsWith("/api/gitlab/")) {
    const named = [body.connectionId, typeof body.prKey === "string" ? gitlabPrKeyConnectionId(body.prKey) : undefined];
    for (const connectionId of named) {
      if (typeof connectionId !== "string" || !connectionId) continue;
      const owner = input.connectionProfile(connectionId);
      if (owner === undefined || owner !== profileId) return outside("connection", connectionId);
    }
  }
  const nestedRef = body.ref;
  const nestedConnectionId =
    nestedRef && typeof nestedRef === "object" ? (nestedRef as { connectionId?: unknown }).connectionId : undefined;
  for (const connectionId of [body.connectionId, nestedConnectionId]) {
    if (typeof connectionId !== "string" || !connectionId) continue;
    const owner = input.connectionProfile(connectionId);
    if (owner !== undefined && owner !== profileId) return outside("connection", connectionId);
  }
  const asserted = body.profileId;
  if (typeof asserted === "string" && asserted && asserted !== profileId) return outside("profile", asserted);
  return { allow: true };
}

/** `${connectionId}:${projectId}:${iid}` → connectionId (the last two segments are numeric; the id itself may hold colons). */
function gitlabPrKeyConnectionId(prKey: string): string | undefined {
  const match = /^(.+):\d+:\d+$/.exec(prKey);
  return match ? match[1] : undefined;
}

function isMobileTerminalFontSizeUpdate(body: Record<string, unknown>): boolean {
  if (Object.keys(body).length !== 1) return false;
  const settings = body.settings;
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) return false;
  const entries = Object.entries(settings);
  if (entries.length !== 1 || entries[0][0] !== "terminalFontSizeRemote") return false;
  const size = entries[0][1];
  return typeof size === "number" && Number.isInteger(size) && size >= 8 && size <= 32;
}

// Only the host preferences exposed in the paired phone's settings pages. Reject an
// entire mixed patch, including any unrecognised keys nested in a permitted section.
const mobileTemplates = z.array(
  z.strictObject({
    id: z.string(),
    title: z.string(),
    command: z.string(),
    icon: z.string(),
    platforms: z.array(z.string()).optional(),
  }),
);
const mobileSettingsUpdate = z.strictObject({
  settings: z
    .strictObject({
      terminalFontSizeRemote: z.number().int().min(8).max(32).optional(),
      git: z
        .strictObject({
          ui: z.strictObject({ showAllActions: z.boolean(), updateStrategy: z.enum(["rebase", "merge"]) }).partial(),
        })
        .optional(),
      notifications: z
        .strictObject({
          programStatus: z.boolean(),
          agentTopic: z.boolean(),
          agentsOnly: z.boolean(),
          subagentCompletion: z.boolean(),
          shellIntegration: z.boolean(),
          notifyOnActivity: z.boolean(),
          promptQuietMs: z.number().int().positive(),
          agentQuietMs: z.number().int().positive(),
          agentQuietFastMs: z.number().int().positive(),
          alertCooldownMs: z.number().int().nonnegative(),
        })
        .partial()
        .optional(),
      tabTemplates: mobileTemplates.optional(),
      tabTemplatesBase: mobileTemplates.optional(),
    })
    .refine((patch) => Object.keys(patch).length > 0 && (!patch.tabTemplatesBase || !!patch.tabTemplates)),
});
