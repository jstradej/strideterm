import { getLogger } from "./logger.js";
import { RemoteClientRegistry } from "./remote-client-registry.js";
import { strayStatePayloadKeys, servesRemoteCore, looksLikeStatePayload, buildRemoteCore } from "./remote-core.js";
import { stripSecretsForRemote } from "./remote-settings-sanitizer.js";
import {
  type ReviewPrActionsState,
  REVIEW_PR_REVIEWER_ACTIONS_CAPABILITY,
  REVIEW_PR_TEAM_REVIEWERS_CAPABILITY,
  isReviewPrReviewerAction,
  withoutReviewPrReviewerActions,
} from "../shared/review-pr-actions.js";
import type { IncomingMessage } from "node:http";

const log = getLogger("remote-server");

/**
 * Per-request remote-response context. Attached to the `ServerResponse` once, at
 * the top of the API branch, so the single `json()` writer can compose+slim
 * EVERY outbound body without threading arguments through ~150 call sites and
 * without a growing list of route intercepts.
 */
export interface RemoteAdaptContext {
  protocol: number;
  /** Negotiated capability set (see selectCapabilities). Drives the v2-vs-legacy
   *  response contract and is echoed back to the client in the core. */
  capabilities: string[];
  /** Monotonic broadcast revision stamped onto the core so the client applies
   *  only newer snapshots (bootstrap→WS handoff). */
  coreRevision: number;
  /** Whether a v2 state payload on this path should be delivered as the full
   *  slim core (bootstrap `/api/state`, activation, WS state frames) or reduced
   *  to a small `{ ok, revision }` mutation ack (every button-click mutation /
   *  refresh). Defaults to false so a mutation never ships a whole core. */
  deliverCore?: boolean;
  sessionId: string;
  registry: RemoteClientRegistry;
  /** Request method, so ETag/304 applies only to idempotent GETs. */
  method?: string;
  /** Accept-Encoding, for opportunistic Brotli/gzip of bootstrap/detail JSON. */
  acceptEncoding?: string;
  /** If-None-Match, for a 304 on an unchanged detail refetch. */
  ifNoneMatch?: string;
  /** Request path — so a mutation ack can report the resources it changed. */
  route?: string;
  /** Parsed request body — set once the dispatch reads it; lets the ack pin the
   *  changed resource key(s) from prKey/workspaceId/projectId. */
  body?: Record<string, unknown>;
  /** True on the managed relay's loopback-origin server, so the token-bearing
   *  share URLs are blanked as well — see StripSecretsOptions.stripShareUrls. */
  stripShareUrls?: boolean;
  /** Mobile WebViews retain their HTTP cache across launches. State and API
   *  responses must never enter that persistent cache. */
  noStore?: boolean;
  /** True for a paired phone, whose payload is narrowed to its profile where other viewers see all. */
  confinedPhone?: boolean;
}

// Only compress JSON above this size — below it the framing/CPU overhead of
// gzip/brotli outweighs the win. The slim core + detail bodies that matter for
// bandwidth are comfortably above this; a `{ ok: true }` is not.
export const JSON_COMPRESS_MIN_BYTES = 1024;

/**
 * POST routes whose renderer handler DISCARDS the whole-payload response on the
 * remote transport (a `setPayload` no-op — the client waits for the WS
 * broadcast). For a v2 client these return a small `{ ok, changedResources,
 * revision }` ack instead of serializing/transferring a whole core "after every
 * button click" (plan §2.10; judge #28/#36). These are the frequent refresh
 * buttons and the provider / review-bridge domain mutations. Everything else
 * (bootstrap, navigation the client adopts) delivers the slim core — see the
 * deliverCore comment where the response context is attached. A route is added
 * here ONLY when its client caller is provably a discard (setPayload); a route
 * the client adopts must stay core, so mis-classification can only over-deliver
 * a (harmless, adopted) core, never wipe state with an ack.
 */
export const ACK_MUTATION_ROUTES = new Set<string>([
  // Refresh buttons — the client discards the response and repaints from the
  // WS broadcast the refresh triggers.
  "/api/git/refresh",
  "/api/azure/refresh",
  "/api/github/refresh",
  "/api/gitlab/refresh",
  "/api/docker/refresh",
  "/api/telegram/refresh",
  "/api/tunnel/refresh",
  // Azure PR / review domain mutations (renderer: setPayload no-op).
  "/api/azure/pull-request/seen",
  "/api/azure/pull-request/comment",
  "/api/azure/pull-request/vote",
  "/api/azure/pull-request/thread-status",
  "/api/azure/pull-request/open",
  "/api/azure/delete-connection",
  // Re-run a CI check (renderer awaits + discards, then emits refresh).
  "/api/azure/rerun-check",
  "/api/github/rerun-check",
  "/api/github/file-viewed",
  "/api/github/comment-reaction",
  "/api/github/review-thread-resolution",
  // GitHub PR / review domain mutations (renderer: setPayload no-op).
  "/api/github/pull-request/seen",
  "/api/github/pull-request/comment",
  "/api/github/pull-request/review",
  "/api/github/pull-request/open",
  "/api/github/delete-connection",
  // GitLab PR / review domain mutations (mirror Azure + GitHub; open-by-reference is adopted by the client, so not here).
  "/api/gitlab/pull-request/seen",
  "/api/gitlab/pull-request/comment",
  "/api/gitlab/pull-request/thread-status",
  "/api/gitlab/pull-request/review-decision",
  "/api/gitlab/pull-request/open",
  "/api/gitlab/delete-connection",
  "/api/gitlab/rerun-check",
  "/api/gitlab/cancel-check",
  // Review-bridge domain mutations (renderer: setPayload no-op).
  "/api/review-bridge/draft/save",
  "/api/review-bridge/draft/delete",
  "/api/review-bridge/draft/queue",
  "/api/review-bridge/draft-comment/create",
  "/api/review-bridge/comment/delete",
  "/api/review-bridge/comment/reply-with-changes",
  "/api/review-bridge/pull-request/sync",
  "/api/review-bridge/agent-prompt/reset",
  // Docker domain mutations (renderer: setPayload no-op — the Docker pane
  // repaints from its `docker` detail resource, refetched via the ack's
  // changedResources / the WS invalidation). Prune routes return { payload,
  // result }: the ack keeps `result` (the reclaimed-size report) and drops only
  // the nested core, so the pane's toast still renders. Read-only docker ops
  // (inspect/top/stats/system-df/volume-read) return strings, not payloads, so
  // they pass through the adapter untouched even though they are not listed.
  "/api/docker/action",
  "/api/docker/compose-action",
  "/api/docker/open-session",
  "/api/docker/image/remove",
  "/api/docker/volume/remove",
  "/api/docker/network/remove",
  "/api/docker/image/pull",
  "/api/docker/image/prune",
  "/api/docker/volume/prune",
  "/api/docker/network/prune",
  "/api/docker/builder/prune",
]);

/**
 * The detail resource keys a mutation/refresh changed, so the ack can name them
 * and the client refetches exactly those interested panes without waiting for
 * the WS invalidation round-trip (the broadcast still covers it — this is a
 * latency optimization, not the correctness path). Derived from the route + the
 * request body's ids; returns [] when the affected resource can't be pinned to a
 * single key (e.g. a whole-provider refresh, where the client relies on the WS
 * invalidations for each changed PR/inbox instead).
 */
function changedResourcesForRoute(route: string, body: Record<string, unknown> | undefined): string[] {
  const b = (body || {}) as Record<string, unknown>;
  const prKey = String(b.prKey || "");
  const wsId = String(b.workspaceId || "");
  const azurePr = (): string[] => (prKey ? [`azure-pr:${prKey}`, `review-bridge:${prKey}`] : []);
  const githubPr = (): string[] => (prKey ? [`github-pr:${prKey}`, `review-bridge:${prKey}`] : []);
  const gitlabPr = (): string[] => (prKey ? [`gitlab-pr:${prKey}`, `review-bridge:${prKey}`] : []);
  switch (route) {
    case "/api/docker/refresh":
    case "/api/docker/action":
    case "/api/docker/compose-action":
    case "/api/docker/image/remove":
    case "/api/docker/volume/remove":
    case "/api/docker/network/remove":
    case "/api/docker/image/pull":
    case "/api/docker/image/prune":
    case "/api/docker/volume/prune":
    case "/api/docker/network/prune":
    case "/api/docker/builder/prune":
      return ["docker"];
    case "/api/azure/refresh":
    case "/api/azure/delete-connection":
      return ["azure-inbox"];
    case "/api/github/refresh":
    case "/api/github/delete-connection":
      return ["github-inbox"];
    case "/api/gitlab/refresh":
    case "/api/gitlab/delete-connection":
      return ["gitlab-inbox"];
    case "/api/git/refresh":
      return b.projectId ? [`git:${String(b.projectId)}`] : [];
    case "/api/azure/pull-request/seen":
    case "/api/azure/pull-request/comment":
    case "/api/azure/pull-request/vote":
    case "/api/azure/pull-request/thread-status":
    case "/api/azure/pull-request/open":
    case "/api/azure/rerun-check":
      return azurePr();
    case "/api/github/pull-request/seen":
    case "/api/github/pull-request/comment":
    case "/api/github/pull-request/review":
    case "/api/github/pull-request/open":
    case "/api/github/rerun-check":
    case "/api/github/file-viewed":
    case "/api/github/comment-reaction":
    case "/api/github/review-thread-resolution":
      return githubPr();
    case "/api/gitlab/pull-request/seen":
    case "/api/gitlab/pull-request/comment":
    case "/api/gitlab/pull-request/thread-status":
    case "/api/gitlab/pull-request/review-decision":
    case "/api/gitlab/pull-request/open":
    case "/api/gitlab/rerun-check":
    case "/api/gitlab/cancel-check":
      return gitlabPr();
    case "/api/review-bridge/draft/save":
    case "/api/review-bridge/draft/delete":
    case "/api/review-bridge/draft/queue":
    case "/api/review-bridge/draft-comment/create":
    case "/api/review-bridge/comment/delete":
    case "/api/review-bridge/comment/reply-with-changes":
    case "/api/review-bridge/pull-request/sync":
      return prKey ? [`review-bridge:${prKey}`] : [];
    // Prompt reset changes the global agent-prompts list — the ack names that
    // single resource so an interested (mounted) review pane refetches it
    // immediately instead of waiting for the WS invalidation round-trip. (Reset
    // is the only remote-reachable prompt mutation; save/delete are desktop IPC.)
    case "/api/review-bridge/agent-prompt/reset":
      return ["agent-prompts"];
    default:
      return [];
  }
}

const warnedStrayStateKeys = new Set<string>();

/**
 * A runtime method that bolts its result onto the state payload
 * (`payload.someResult = …`) works over desktop IPC but loses that result for
 * every protocol-2 client: the core is an allowlist and an ack carries no
 * payload at all. Name it once per route so the defect shows up in the log
 * instead of as a silently missing result on the phone.
 */
function warnStrayStateKeys(payload: unknown, route: string | undefined): void {
  const keys = strayStatePayloadKeys(payload);
  if (!keys.length) return;
  const signature = `${route || ""}|${keys.join(",")}`;
  if (warnedStrayStateKeys.has(signature)) return;
  warnedStrayStateKeys.add(signature);
  log.warn("remote response drops fields bolted onto the state payload — return them beside it as { payload, … }", {
    route,
    keys,
  });
}

/**
 * The one remote response adapter. Given any runtime result, it:
 *  - strips the master token (stripSecretsForRemote);
 *  - if the body IS a full desktop state payload → composes it per-client and,
 *    for a protocol-2 client, replaces it with the slim `RemoteStateV2` core;
 *  - if the body has a NESTED `payload` (mutation/verification results) → does
 *    the same to that nested payload, leaving the envelope intact;
 *  - otherwise passes the (stripped) small result through untouched.
 *
 * A remote HTTP/WS response therefore can never accidentally ship a raw desktop
 * `StatePayload`, even when the runtime method returns `getPayload()`. Legacy
 * (protocol < 2) clients still get the full composed payload — no silent slim.
 */
export function adaptRemoteResponse(body: unknown, ctx: RemoteAdaptContext): unknown {
  const stripped = stripSecretsForRemote(body, { stripShareUrls: ctx.stripShareUrls });
  const v2 = servesRemoteCore(ctx.capabilities);
  if (v2) {
    warnStrayStateKeys(stripped, ctx.route);
    warnStrayStateKeys((stripped as Record<string, unknown> | null)?.payload, ctx.route);
  }
  // A v2 client receives a full slim core ONLY on the core-delivery paths
  // (bootstrap / activation / WS state). Every other state-bearing response is a
  // mutation/refresh result: it must NOT serialize+transfer a whole core after a
  // button click — the client already applies the WS state:updated broadcast +
  // per-resource invalidations the mutation triggers. Return a small targeted
  // ack instead. Legacy (v1) clients keep the full composed payload.
  if (looksLikeStatePayload(stripped)) {
    if (v2 && !ctx.deliverCore) return mutationAck(ctx);
    return composeAndSlim(stripped as Record<string, unknown>, ctx);
  }
  if (stripped && typeof stripped === "object") {
    const rec = stripped as Record<string, unknown>;
    const nested = rec.payload;
    if (looksLikeStatePayload(nested)) {
      if (v2 && !ctx.deliverCore) {
        // Drop the nested core; keep any small envelope fields (ok, result, …).
        const rest = { ...rec };
        delete rest.payload;
        const changedResources = ctx.route ? changedResourcesForRoute(ctx.route, ctx.body) : [];
        return { ok: true, changedResources, ...rest, revision: ctx.coreRevision };
      }
      return { ...rec, payload: composeAndSlim(nested as Record<string, unknown>, ctx) };
    }
  }
  return stripped;
}

/** The small targeted result a v2 mutation/refresh returns instead of a core.
 *  `revision` is the server's current broadcast revision so the client can tell
 *  its state moved; `changedResources` names the detail keys the mutation
 *  touched so the client refetches exactly those interested panes (the
 *  authoritative new core + per-resource invalidations also ride the WS
 *  state:updated broadcast the mutation triggers — the ack just skips the
 *  round-trip). */
export function mutationAck(ctx: RemoteAdaptContext): Record<string, unknown> {
  const changedResources = ctx.route ? changedResourcesForRoute(ctx.route, ctx.body) : [];
  return { ok: true, changedResources, revision: ctx.coreRevision };
}

function composeAndSlim(payload: Record<string, unknown>, ctx: RemoteAdaptContext): unknown {
  const bound = Boolean(ctx.sessionId && ctx.registry.get(ctx.sessionId));
  let composed = (bound ? ctx.registry.composePayload(ctx.sessionId, payload) : payload) as Record<string, unknown>;
  if (composed.jiraWorkspaceViews) {
    const profileId =
      ctx.registry.get(ctx.sessionId)?.profileId ?? ctx.registry.resolveFallbackProfileId(payload.appState);
    const appState = composed.appState as { workspaces?: Array<{ id: string; profileId?: string }> };
    const workspaceIds = new Set(
      (appState.workspaces || [])
        .filter((workspace) => (workspace.profileId || "default") === profileId)
        .map((workspace) => workspace.id),
    );
    const views = composed.jiraWorkspaceViews as Record<string, { workspaceId: string; profileId: string }>;
    composed = {
      ...composed,
      jiraWorkspaceViews: Object.fromEntries(
        Object.entries(views).filter(
          ([id, state]) => workspaceIds.has(id) && state.workspaceId === id && state.profileId === profileId,
        ),
      ),
    };
  }
  const meta = composed.meta as { recoveryCandidates?: Array<{ profileId?: string }> } | undefined;
  if (ctx.confinedPhone && meta?.recoveryCandidates) {
    // A new object: the same payload is composed again for every other socket.
    const profileId = ctx.registry.get(ctx.sessionId)?.profileId;
    composed = {
      ...composed,
      meta: {
        ...meta,
        recoveryCandidates: meta.recoveryCandidates.filter((c) => (c.profileId || "default") === profileId),
      },
    };
  }
  const reviewPrActions = composed.reviewPrActions as ReviewPrActionsState | undefined;
  const supportsReviewRequests = ctx.capabilities.includes(REVIEW_PR_REVIEWER_ACTIONS_CAPABILITY);
  const supportsTeamReviewers = ctx.capabilities.includes(REVIEW_PR_TEAM_REVIEWERS_CAPABILITY);
  if (reviewPrActions && (!supportsReviewRequests || !supportsTeamReviewers)) {
    composed = {
      ...composed,
      reviewPrActions: {
        pending: reviewPrActions.pending
          .filter((proposal) => supportsReviewRequests || !isReviewPrReviewerAction(proposal.action))
          .filter((proposal) => supportsTeamReviewers || !proposal.options.reviewerLogin?.includes("/"))
          .map((proposal) =>
            supportsReviewRequests
              ? proposal
              : { ...proposal, snapshot: withoutReviewPrReviewerActions(proposal.snapshot) },
          ),
      },
    };
  }
  if (!servesRemoteCore(ctx.capabilities)) return composed;
  // v2 core is ALWAYS profile-scoped. A bound socket carries its profile in the
  // composed remoteClient; an unbound socket is scoped to the server's default
  // profile (never every profile) via opts.profileId.
  const profileId = bound
    ? undefined
    : ctx.registry.resolveFallbackProfileId((payload as Record<string, unknown>).appState);
  return buildRemoteCore(composed as Record<string, unknown>, {
    coreRevision: ctx.coreRevision,
    capabilities: ctx.capabilities,
    ...(profileId !== undefined ? { profileId } : {}),
  });
}

/** Protocol version a request advertises (header wins, then `?sp=`, else 1). */
export function requestProtocol(requestUrl: string, headers: IncomingMessage["headers"]): number {
  const raw = headers["x-strideterm-state-protocol"];
  const fromHeader = Array.isArray(raw) ? raw[0] : raw;
  if (fromHeader) return Number(fromHeader) || 1;
  const sp = new URL(requestUrl || "/", "http://localhost").searchParams.get("sp");
  return sp ? Number(sp) || 1 : 1;
}

/** Capabilities a request advertises (`X-Strideterm-Capabilities` header wins,
 *  then `?caps=`; comma-separated). Empty list when none advertised — a plain
 *  `?sp=2` client then implicitly gets the full set (see selectCapabilities). */
export function requestCapabilities(requestUrl: string, headers: IncomingMessage["headers"]): string[] {
  const raw = headers["x-strideterm-capabilities"];
  const fromHeader = Array.isArray(raw) ? raw[0] : raw;
  const source = fromHeader ?? new URL(requestUrl || "/", "http://localhost").searchParams.get("caps") ?? "";
  return source
    .split(",")
    .map((c) => c.trim())
    .filter(Boolean);
}

/** The bootstrap revision a WS client echoes back (`?rev=`), or null when it has
 *  not bootstrapped yet (first connect) — see the WS open handler. */
export function requestBootstrapRevision(requestUrl: string): number | null {
  const rev = new URL(requestUrl || "/", "http://localhost").searchParams.get("rev");
  if (rev === null) return null;
  const n = Number(rev);
  return Number.isFinite(n) ? n : null;
}
