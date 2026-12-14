import { preferredRemoteUrl, withRemoteToken } from "../app/helpers.js";
import type { Ref } from "vue";
import type { StatePayload } from "../../electron/shared/types/state.js";
import type { Transport, CallableTransport, TransportPayload } from "../transport.js";
import { useRemoteDetailsStore } from "./remote-details.js";
import { adoptRestoredSession } from "./app-session-restore.js";
import type { ReviewGitOperations, ReviewGitOutcome } from "./review-git-operations.js";
import {
  providerFromWorkspaceKind,
  REVIEW_PROVIDERS,
  type ReviewProviderId,
  type ReviewWorkspaceKind,
} from "../../electron/shared/review-providers.js";

/**
 * Mirror of the backend `PruneResult` shape (electron/backend/docker-manager).
 * Duplicated here to avoid pulling backend types into the renderer bundle.
 */
export interface DockerPruneResult {
  kind: "image" | "volume" | "network" | "builder";
  deletedNames: string[];
  reclaimed: string;
  raw: string;
}

interface ApiActionsCtx {
  payload: Ref<StatePayload | null>;
  activeViewId: Ref<string | null>;
  activeSessionId: Ref<string | null>;
  splitGroup: Ref<{ layout: string; viewIds: string[] } | null>;
  remoteAccessMode: Ref<string>;
  selectedLanUrl: Ref<string>;
  getApi: () => Transport;
  /** Adopt a payload returned by an API call. Re-scopes `payload.workspace`
   *  (always the DESKTOP's active workspace as the backend builds it) to this
   *  viewer's own workspace — see store.adoptPayload. Never assign an API
   *  response to `ctx.payload.value` directly: on a remote/mobile client that
   *  jumps the tab strip and pane to whatever the desktop has open. */
  adoptPayload: (payload: StatePayload) => void;
  withSuppressedBroadcast: (fn: () => Promise<void>) => Promise<void>;
  /** In-app ConfirmDialog helper — replaces native window.confirm so the
   *  prompt is themed, non-blocking, and works in remote/mobile clients
   *  where browser dialogs don't apply. Provided by createWorkspaceActions. */
  confirmInApp: (opts: {
    title: string;
    message: string;
    confirmLabel?: string;
    cancelLabel?: string;
    danger?: boolean;
  }) => Promise<boolean>;
  /** Single source of truth for "which profile does the current viewer belong
   *  to" — see resolveViewerProfileId in stores/app.ts. */
  resolveViewerProfileId: (sourcePayload: unknown, opts: { isRemote: boolean; windowId: string }) => string | null;
  /** Review Git operations: start at once, learn the outcome by event / payload. */
  reviewGit: ReviewGitOperations;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyApi = any;

/**
 * Azure DevOps / GitHub / GitLab review-workspace + connection actions are structurally
 * identical between the providers — only the transport method names and
 * the connection-type display copy differ. `makeProviderApiActions` generates
 * the shared bodies once; `createApiActions` below assigns the results onto
 * the provider-specific exported names (refreshAzure/refreshGitHub, etc.) so
 * every existing call site keeps working unchanged.
 *
 * NOT covered here (real behavior differs, not just naming — see callers in
 * createApiActions): azureComment (threaded: threadId/parentCommentId) vs
 * githubComment (flat body); azureVote/azureResolveThread/azureReactivateThread
 * (Azure-only thread & vote model) vs githubSubmitReview (GitHub's review
 * event/body model).
 */
export type ProviderKind = ReviewWorkspaceKind;

/** Workspace-kind vocabulary (`azure`) for a registry provider id (`azure-devops`). */
export function providerKindOf(provider: ReviewProviderId): ProviderKind {
  return REVIEW_PROVIDERS[provider].workspaceKind;
}

/** Registry provider id for a workspace-kind value; throws for an unknown value (never falls back to Azure). */
export function providerIdOfKind(kind: ProviderKind): ReviewProviderId {
  const id = providerFromWorkspaceKind(kind);
  if (!id) throw new Error(`Unknown review provider: ${String(kind)}`);
  return id;
}

/** A connection draft every provider's save schema accepts. */
export type ConnectionDraft = TransportPayload<"saveAzureConnection"> &
  TransportPayload<"saveGitHubConnection"> &
  TransportPayload<"saveGitLabConnection">;

interface ProviderApiMethods {
  /** Human copy for the delete-connection confirm dialog, e.g. "Azure DevOps connection". */
  displayName: string;
  refresh: (api: CallableTransport) => Promise<AnyApi>;
  markPrSeen: (api: CallableTransport, prKey: string) => Promise<AnyApi>;
  openPullRequest: (
    api: AnyApi,
    args: {
      prKey: string;
      workspaceId: string;
      forceReview?: boolean;
      expectedNodeId?: string;
      expectedRestId?: number;
    },
  ) => Promise<AnyApi>;
  deleteConnection: (api: CallableTransport, connectionId: string) => Promise<AnyApi>;
  saveConnection: (api: CallableTransport, draft: ConnectionDraft) => Promise<AnyApi>;
}

const PROVIDER_API_METHODS: Record<ProviderKind, ProviderApiMethods> = {
  azure: {
    displayName: "Azure DevOps connection",
    refresh: (api) => api.refreshAzure(),
    markPrSeen: (api, prKey) => api.markAzurePullRequestSeen(prKey),
    openPullRequest: (api, args) => api.openAzurePullRequest(args),
    deleteConnection: (api, connectionId) => api.deleteAzureConnection(connectionId),
    saveConnection: (api, draft) => api.saveAzureConnection(draft),
  },
  github: {
    displayName: "GitHub connection",
    refresh: (api) => api.refreshGitHub(),
    markPrSeen: (api, prKey) => api.markGitHubPullRequestSeen(prKey),
    openPullRequest: (api, args) => api.openGitHubPullRequest(args),
    deleteConnection: (api, connectionId) => api.deleteGitHubConnection(connectionId),
    saveConnection: (api, draft) => api.saveGitHubConnection(draft),
  },
  gitea: {
    displayName: "Gitea connection",
    refresh: async (api) => {
      await api.giteaRequest({ operation: "refresh" });
      return api.getState();
    },
    markPrSeen: async (api, prKey) => {
      await api.giteaRequest({ operation: "seen", prKey });
      return api.getState();
    },
    openPullRequest: async (api, { prKey, workspaceId, forceReview }) => {
      const result = await api.giteaRequest({
        operation: "open",
        prKey,
        workspaceId: workspaceId || undefined,
        forceReview,
      });
      return result?.payload || api.getState();
    },
    deleteConnection: async (api, connectionId) => {
      await api.deleteGiteaConnection(connectionId);
      return api.getState();
    },
    saveConnection: (api, draft) => {
      const { id, label, hostUrl, pat, repositoryFilters, enabled, pollSeconds, reviewRoot } = draft;
      return api.saveGiteaConnection({
        id: id || undefined,
        label,
        hostUrl: hostUrl || "",
        pat,
        repositoryFilters: Array.isArray(repositoryFilters) ? repositoryFilters : undefined,
        enabled,
        pollSeconds,
        reviewRoot,
      });
    },
  },
  gitlab: {
    displayName: "GitLab connection",
    refresh: (api) => api.refreshGitLab(),
    markPrSeen: (api, prKey) => api.markGitLabPullRequestSeen(prKey),
    openPullRequest: (api, args) => api.openGitLabPullRequest(args),
    deleteConnection: (api, connectionId) => api.deleteGitLabConnection(connectionId),
    saveConnection: (api, draft) => api.saveGitLabConnection(draft),
  },
};

export function makeProviderApiActions(
  ctx: Pick<ApiActionsCtx, "getApi" | "confirmInApp">,
  setPayload: (p: StatePayload) => void,
  provider: ProviderKind,
) {
  // eslint-disable-next-line security/detect-object-injection -- provider is the narrow ProviderKind union, not user input
  const m = PROVIDER_API_METHODS[provider];
  if (!m) throw new Error(`Unknown review provider: ${String(provider)}`);

  async function refresh(): Promise<void> {
    setPayload((await m.refresh(ctx.getApi() as CallableTransport)) as StatePayload);
  }

  async function markPrSeen(prKey: string): Promise<void> {
    if (!prKey) return;
    setPayload((await m.markPrSeen(ctx.getApi() as CallableTransport, prKey)) as StatePayload);
  }

  async function openPullRequest(
    prKey: string,
    workspaceId: string,
    {
      forceReview = false,
      expectedNodeId,
      expectedRestId,
    }: { forceReview?: boolean; expectedNodeId?: string; expectedRestId?: number } = {},
  ): Promise<void> {
    if (!prKey) return;
    setPayload(
      (await m.openPullRequest(ctx.getApi() as CallableTransport, {
        prKey,
        workspaceId: workspaceId || "",
        forceReview,
        ...(expectedNodeId && { expectedNodeId }),
        ...(expectedRestId !== undefined && { expectedRestId }),
      })) as StatePayload,
    );
  }

  async function deleteConnection(connectionId: string): Promise<void> {
    if (!connectionId) return;
    const confirmed = await ctx.confirmInApp({
      title: `Delete ${m.displayName}?`,
      message: `This ${m.displayName} will be removed.`,
      confirmLabel: "Delete",
      danger: true,
    });
    if (!confirmed) return;
    setPayload((await m.deleteConnection(ctx.getApi() as CallableTransport, connectionId)) as StatePayload);
  }

  async function saveConnection(draft: ConnectionDraft): Promise<void> {
    const result = (await m.saveConnection(ctx.getApi() as CallableTransport, draft)) as AnyApi;
    setPayload((result.payload || result) as StatePayload);
  }

  return {
    refresh,
    markPrSeen,
    openPullRequest,
    deleteConnection,
    saveConnection,
  };
}

/**
 * Domain-specific API actions (azure, review bridge, agent, remote, docker, profile/settings).
 * These are thin wrappers that call the transport API and write the result to payload.
 */
export function createApiActions(ctx: ApiActionsCtx) {
  // ctx = { payload, activeViewId, activeSessionId, splitGroup,
  //         remoteAccessMode, selectedLanUrl,
  //         getApi, withSuppressedBroadcast }

  /**
   * Adopt a mutation/refresh response into the reactive state.
   *
   * On the REMOTE slim core this is a deliberate no-op: these callers are the
   * frequent refresh buttons + provider/review-bridge domain mutations, whose
   * response the client must not swap into its whole state "after every button
   * click". The server answers those with a small targeted ack
   * (`{ ok, changedResources, revision }`, not a core) and then broadcasts the
   * authoritative new core (state:updated, newer coreRevision) plus the relevant
   * per-resource invalidations, which the app store applies — so the renderer
   * waits for the targeted update. As a latency optimization the ack also names
   * the resources it changed; we proactively refetch the interested ones here so
   * a visible pane repaints on the mutation's own response instead of waiting for
   * the WS invalidation round-trip. (Navigation mutations that the renderer DOES
   * adopt synchronously — save/activate/reorder/settings — go through their own
   * `payload.value =` assignment and receive the slim core, not this no-op.)
   * Desktop keeps adopting its full IPC payload for immediacy.
   */
  function setPayload(nextPayload: StatePayload): void {
    if (ctx.getApi().isRemote) {
      const changed = (nextPayload as unknown as { changedResources?: unknown })?.changedResources;
      if (Array.isArray(changed) && changed.length) {
        useRemoteDetailsStore().invalidateResources(changed.filter((r): r is string => typeof r === "string"));
      }
      return;
    }
    ctx.adoptPayload(nextPayload);
  }

  // --- Azure -----------------------------------------------------------

  const azureApi = makeProviderApiActions(ctx, setPayload, "azure");

  // `vote` and `threadId` must stay numbers: azureVoteSchema and
  // azureThreadStatusSchema (z.number()) refuse "10" at the IPC boundary,
  // before anything reaches Azure DevOps.
  async function azureVote(prKey: string, vote: number): Promise<void> {
    if (!prKey) return;
    setPayload((await (ctx.getApi() as CallableTransport).voteAzurePullRequest({ prKey, vote })) as StatePayload);
  }

  async function azureResolveThread(prKey: string, threadId: number): Promise<void> {
    if (!prKey || !threadId) return;
    setPayload(
      (await (ctx.getApi() as CallableTransport).updateAzureThreadStatus({
        prKey,
        threadId,
        status: "fixed",
      })) as StatePayload,
    );
  }

  async function azureReactivateThread(prKey: string, threadId: number): Promise<void> {
    if (!prKey || !threadId) return;
    setPayload(
      (await (ctx.getApi() as CallableTransport).updateAzureThreadStatus({
        prKey,
        threadId,
        status: "active",
      })) as StatePayload,
    );
  }

  async function azureComment(
    prKey: string,
    content: string,
    threadId: number | null = null,
    parentCommentId = 0,
  ): Promise<void> {
    if (!prKey) return;
    setPayload(
      (await (ctx.getApi() as CallableTransport).commentAzurePullRequest({
        prKey,
        content,
        threadId,
        parentCommentId,
      })) as StatePayload,
    );
  }

  // --- Review bridge ---------------------------------------------------

  async function saveReviewBridgeDraft(params: TransportPayload<"saveReviewBridgeDraft">): Promise<void> {
    setPayload((await (ctx.getApi() as CallableTransport).saveReviewBridgeDraft(params)) as StatePayload);
  }

  async function deleteReviewBridgeDraft(prKey: string, draftId: string): Promise<void> {
    if (!prKey || !draftId) return;
    const confirmed = await ctx.confirmInApp({
      title: "Delete draft?",
      message: "This draft will be removed. This cannot be undone.",
      confirmLabel: "Delete",
      danger: true,
    });
    if (!confirmed) return;
    setPayload((await (ctx.getApi() as CallableTransport).deleteReviewBridgeDraft({ prKey, draftId })) as StatePayload);
  }

  async function queueReviewBridgeDraft(
    prKey: string,
    draftId?: string,
    commentKey?: string,
    confirmedUncertainAt?: string,
  ): Promise<void> {
    if (!prKey || (!draftId && !commentKey)) return;
    if (confirmedUncertainAt) {
      if (!draftId) return;
      const confirmed = await ctx.confirmInApp({
        title: "Queue draft again?",
        message: "Check the pull request on GitHub. Queue this draft again only if its comment is absent.",
        confirmLabel: "Comment is absent",
      });
      if (!confirmed) return;
    }
    const queueIdentifier = draftId ? { draftId } : { commentKey };
    setPayload(
      (await (ctx.getApi() as CallableTransport).queueReviewBridgeDraft({
        prKey,
        ...queueIdentifier,
        ...(confirmedUncertainAt && { confirmedUncertainAt }),
      })) as StatePayload,
    );
  }

  async function deleteReviewBridgeComment(prKey: string, commentKey: string): Promise<void> {
    if (!prKey || !commentKey) return;
    const confirmed = await ctx.confirmInApp({
      title: "Delete draft comment?",
      message: "This draft comment will be removed. This cannot be undone.",
      confirmLabel: "Delete",
      danger: true,
    });
    if (!confirmed) return;
    setPayload(
      (await (ctx.getApi() as CallableTransport).deleteReviewBridgeComment({
        prKey,
        commentKey,
      })) as StatePayload,
    );
  }

  async function createReviewBridgeDraftComment(
    params: TransportPayload<"createReviewBridgeDraftComment">,
  ): Promise<void> {
    setPayload((await (ctx.getApi() as CallableTransport).createReviewBridgeDraftComment(params)) as StatePayload);
  }

  async function syncGitHubInlineReview(params: TransportPayload<"syncGitHubInlineReview">): Promise<void> {
    const api = ctx.getApi();
    if (!api.syncGitHubInlineReview) throw new Error("Batch GitHub review requires the desktop app.");
    setPayload((await api.syncGitHubInlineReview(params)) as StatePayload);
  }

  async function syncReviewBridgePullRequest(prKey: string): Promise<void> {
    if (!prKey) return;
    setPayload((await (ctx.getApi() as CallableTransport).syncReviewBridgePullRequest({ prKey })) as StatePayload);
  }

  // The per-PR review-bridge context lives in `payload.reviewBridge` on desktop
  // but in the on-demand detail cache on the remote slim core (the core drops
  // it). Read whichever is populated so the draft actions work on both.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function readReviewBridge(prKey: string): any {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const fromPayload = (ctx.payload.value as any)?.reviewBridge?.pullRequests?.[prKey];
    if (fromPayload) return fromPayload;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return (useRemoteDetailsStore().get(`review-bridge:${prKey}`) as any) || {};
  }

  async function reviewBridgeDeleteAllDrafts(prKey: string): Promise<void> {
    if (!prKey) return;
    const bridge = readReviewBridge(prKey);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const drafts = ((bridge.drafts || []) as any[]).filter((d: AnyApi) => d.status === "draft");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const draftComments = ((bridge.comments || []) as any[]).filter(
      (c: AnyApi) => c.commentKind === "draft" || c.commentKind === "local-comment",
    );
    const totalCount = drafts.length + draftComments.length;
    if (!totalCount) return;
    const confirmed = await ctx.confirmInApp({
      title: "Delete all drafts?",
      message: `Delete ${drafts.length} draft${drafts.length !== 1 ? "s" : ""} and ${draftComments.length} draft comment${draftComments.length !== 1 ? "s" : ""}? This cannot be undone.`,
      confirmLabel: "Delete all",
      danger: true,
    });
    if (!confirmed) return;
    const api = ctx.getApi() as CallableTransport;
    for (const comment of draftComments) {
      setPayload(
        (await api.deleteReviewBridgeComment({
          prKey,
          commentKey: comment.commentKey,
        })) as StatePayload,
      );
    }
    for (const draft of drafts) {
      if (!draftComments.some((c: AnyApi) => c.commentKey === draft.commentKey)) {
        setPayload((await api.deleteReviewBridgeDraft({ prKey, draftId: draft.draftId })) as StatePayload);
      }
    }
  }

  async function reviewBridgeQueueAllDrafts(prKey: string): Promise<void> {
    if (!prKey) return;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const drafts = ((readReviewBridge(prKey).drafts || []) as any[]).filter((d: AnyApi) => d.status === "draft");
    if (!drafts.length) return;
    const api = ctx.getApi() as CallableTransport;
    for (const draft of drafts) {
      setPayload((await api.queueReviewBridgeDraft({ prKey, draftId: draft.draftId })) as StatePayload);
    }
  }

  // --- Review checkout Git (one flow for both providers; the runtime picks the provider) ---

  /** Refresh: fast-forward, or reset onto a rewritten PR branch (asks first when commits would be discarded). */
  async function refreshReviewCheckout(workspaceId: string): Promise<ReviewGitOutcome> {
    if (!workspaceId) return null;
    return ctx.reviewGit.run("refresh", workspaceId);
  }

  /** Rebase onto the PR TARGET branch (asks first). Never pushes. */
  async function rebaseReviewCheckout(workspaceId: string): Promise<ReviewGitOutcome> {
    if (!workspaceId) return null;
    return ctx.reviewGit.run("rebase", workspaceId);
  }

  /** Push HEAD to the PR SOURCE branch; `force` replaces it using a lease on the exact live commit. */
  async function pushReviewCheckout(workspaceId: string, { force = false } = {}): Promise<ReviewGitOutcome> {
    if (!workspaceId) return null;
    return ctx.reviewGit.run(force ? "force-push" : "push", workspaceId);
  }

  /**
   * Push (`force`: force push with a lease, for a rewritten history), then publish
   * queued drafts. Reports the push and each comment independently.
   */
  async function pushAndPublishReview(workspaceId: string, { force = false } = {}): Promise<ReviewGitOutcome> {
    if (!workspaceId) return null;
    return ctx.reviewGit.run(force ? "force-push-and-publish" : "push-and-publish", workspaceId);
  }

  /**
   * GitLab "Send as review" (plan §5.8): per-item draft notes, one publication, an optional approval. The outcome
   * carries a result per step; a step that did not finish leaves the review recoverable (finish or discard).
   */
  async function gitlabSubmitReview(
    workspaceId: string,
    review: { decision: "none" | "approve" | "request_changes" | "reviewed"; expectedSha: string; note?: string },
  ): Promise<ReviewGitOutcome> {
    if (!workspaceId) return null;
    return ctx.reviewGit.run("submit-review", workspaceId, { review });
  }

  async function gitlabFinishReview(workspaceId: string, operationId: string): Promise<ReviewGitOutcome> {
    if (!workspaceId) return null;
    return ctx.reviewGit.run("finish-review", workspaceId, { review: { operationId } });
  }

  async function gitlabDiscardReview(workspaceId: string, operationId: string): Promise<ReviewGitOutcome> {
    if (!workspaceId) return null;
    return ctx.reviewGit.run("discard-review", workspaceId, { review: { operationId } });
  }

  function isReviewGitBusy(workspaceId: string, kinds?: string[]): boolean {
    return ctx.reviewGit.isBusy(workspaceId, kinds);
  }

  // --- GitHub ------------------------------------------------------------

  const githubApi = makeProviderApiActions(ctx, setPayload, "github");

  async function setGitHubFileViewed(payload: TransportPayload<"setGitHubFileViewed">) {
    const api = ctx.getApi();
    if (!api?.setGitHubFileViewed) throw new Error("Updating GitHub file viewed state is unavailable.");
    setPayload((await api.setGitHubFileViewed(payload)) as StatePayload);
  }

  async function setGitHubCommentReaction(payload: TransportPayload<"setGitHubCommentReaction">) {
    const api = ctx.getApi();
    if (!api?.setGitHubCommentReaction) throw new Error("Updating GitHub reactions is unavailable.");
    setPayload((await api.setGitHubCommentReaction(payload)) as StatePayload);
  }

  async function setGitHubReviewThreadResolved(prKey: string, rootCommentId: number, resolved: boolean) {
    const api = ctx.getApi();
    if (!api?.setGitHubReviewThreadResolved) throw new Error("Updating GitHub review threads is unavailable.");
    const payload = await api.setGitHubReviewThreadResolved({ prKey, rootCommentId, resolved });
    setPayload(payload as StatePayload);
  }

  async function githubComment(prKey: string, body: string): Promise<void> {
    if (!prKey) return;
    setPayload((await (ctx.getApi() as CallableTransport).commentGitHubPullRequest({ prKey, body })) as StatePayload);
  }

  async function githubSubmitReview(
    prKey: string,
    event: TransportPayload<"submitGitHubPullRequestReview">["event"],
    body = "",
  ): Promise<void> {
    if (!prKey) return;
    setPayload(
      (await (ctx.getApi() as CallableTransport).submitGitHubPullRequestReview({
        prKey,
        event,
        body,
      })) as StatePayload,
    );
  }

  // --- GitLab ------------------------------------------------------------

  const gitlabApi = makeProviderApiActions(ctx, setPayload, "gitlab");
  const giteaApi = makeProviderApiActions(ctx, setPayload, "gitea");

  async function giteaRequest<T>(input: TransportPayload<"giteaRequest">): Promise<T> {
    const call = ctx.getApi()?.giteaRequest;
    if (!call) throw new Error("Gitea is unavailable on this host.");
    return (await call(input)) as T;
  }

  async function gitlabComment(params: TransportPayload<"commentGitLabPullRequest">): Promise<void> {
    if (!params.prKey) return;
    setPayload((await (ctx.getApi() as CallableTransport).commentGitLabPullRequest(params)) as StatePayload);
  }

  async function gitlabThreadStatus(prKey: string, discussionId: string, resolved: boolean): Promise<void> {
    if (!prKey || !discussionId) return;
    setPayload(
      (await (ctx.getApi() as CallableTransport).updateGitLabThreadStatus({
        prKey,
        discussionId,
        resolved,
      })) as StatePayload,
    );
  }

  async function gitlabReviewDecision(
    prKey: string,
    decision: TransportPayload<"setGitLabReviewDecision">["decision"],
    expectedSha: string,
  ): Promise<void> {
    if (!prKey) return;
    setPayload(
      (await (ctx.getApi() as CallableTransport).setGitLabReviewDecision({
        prKey,
        decision,
        expectedSha,
      })) as StatePayload,
    );
  }

  // Re-run / cancel return nothing the renderer adopts: the caller refreshes the PR detail afterwards, as for
  // GitHub and Azure. A failure rejects so the pane shows it.
  async function gitlabRerunCheck(
    prKey: string,
    checkItem: Parameters<CallableTransport["rerunGitLabCheck"]>[1],
  ): Promise<void> {
    if (!prKey) return;
    await (ctx.getApi() as CallableTransport).rerunGitLabCheck(prKey, checkItem);
  }

  async function gitlabCancelCheck(
    prKey: string,
    checkItem: Parameters<CallableTransport["cancelGitLabCheck"]>[1],
  ): Promise<void> {
    if (!prKey) return;
    await (ctx.getApi() as CallableTransport).cancelGitLabCheck(prKey, checkItem);
  }

  /** Reads one job log on demand; the log is never part of the state payload. */
  async function gitlabJobLog(params: TransportPayload<"readGitLabJobLog">): Promise<unknown> {
    return (ctx.getApi() as CallableTransport).readGitLabJobLog(params);
  }

  async function gitlabOpenByReference(params: TransportPayload<"openGitLabPullRequestByReference">): Promise<void> {
    if (!params.reference) return;
    setPayload((await (ctx.getApi() as CallableTransport).openGitLabPullRequestByReference(params)) as StatePayload);
  }

  /** Which provider and connection the profile has for a git remote URL; `null` when none matches. */
  async function gitProviderForRemote(
    params: TransportPayload<"gitProviderForRemote">,
  ): Promise<{ provider: ReviewProviderId; connectionId: string } | null> {
    return ((await (ctx.getApi() as CallableTransport).gitProviderForRemote(params)) ?? null) as {
      provider: ReviewProviderId;
      connectionId: string;
    } | null;
  }

  // --- Agent prompts ---------------------------------------------------

  async function saveAgentPrompt(params: TransportPayload<"saveAgentPrompt">): Promise<void> {
    setPayload((await (ctx.getApi() as CallableTransport).saveAgentPrompt(params)) as StatePayload);
  }

  async function resetAgentPrompts(): Promise<void> {
    setPayload((await (ctx.getApi() as CallableTransport).resetAgentPrompts()) as StatePayload);
  }

  async function deleteAgentPrompt(promptId: string): Promise<void> {
    if (!promptId) return;
    const confirmed = await ctx.confirmInApp({
      title: "Delete prompt?",
      message: "This prompt will be removed.",
      confirmLabel: "Delete",
      danger: true,
    });
    if (!confirmed) return;
    setPayload((await (ctx.getApi() as CallableTransport).deleteAgentPrompt({ promptId })) as StatePayload);
  }

  // --- Remote access ---------------------------------------------------

  function setRemoteMode(mode: string): void {
    if (["lan", "cloudflare", "vps"].includes(mode)) {
      ctx.remoteAccessMode.value = mode;
    }
  }

  async function toggleRemoteAccess(): Promise<void> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const enabled = !(ctx.payload.value as any)?.appState?.settings?.remoteAccess?.enabled;
    setPayload(
      (await (ctx.getApi() as CallableTransport).updateSettings({
        remoteAccess: { enabled },
      })) as StatePayload,
    );
  }

  async function regenerateRemoteToken(): Promise<void> {
    setPayload((await ctx.getApi().regenerateRemoteToken()) as StatePayload);
  }

  async function saveCustomPublicUrl(url: string): Promise<void> {
    setPayload(
      (await (ctx.getApi() as CallableTransport).updateSettings({
        remoteAccess: { customPublicUrl: url },
      })) as StatePayload,
    );
  }

  async function clearCustomPublicUrl(): Promise<void> {
    setPayload(
      (await (ctx.getApi() as CallableTransport).updateSettings({
        remoteAccess: { customPublicUrl: "" },
      })) as StatePayload,
    );
  }

  async function createCloudflareTunnel(): Promise<void> {
    setPayload((await (ctx.getApi() as CallableTransport).createCloudflareTunnel()) as StatePayload);
  }

  async function stopCloudflareTunnel(): Promise<void> {
    setPayload((await (ctx.getApi() as CallableTransport).stopCloudflareTunnel()) as StatePayload);
  }

  async function refreshTunnel(): Promise<void> {
    setPayload((await (ctx.getApi() as CallableTransport).refreshTunnel()) as StatePayload);
  }

  function pickLanUrl(url: string): void {
    if (url) ctx.selectedLanUrl.value = url;
  }

  function getRemoteShareUrl(): string {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const p = ctx.payload.value as any;
    const isRemote = ctx.getApi().isRemote;
    // A remote client never shares a remote-access URL of its own — this UI
    // is desktop-only, so no profile scoping is attempted when already remote.
    const windowId = (window as AnyApi).strideterm?.startupFlags?.windowId || "";
    const profileId = isRemote ? "" : ctx.resolveViewerProfileId(p, { isRemote: false, windowId }) || "";
    return withRemoteToken(
      preferredRemoteUrl({
        urls: p?.remoteAccess?.urls || [],
        tunnelUrl: p?.remoteAccess?.tunnel?.publicUrl || "",
        customPublicUrl: p?.appState?.settings?.remoteAccess?.customPublicUrl || "",
      }),
      p?.appState?.settings?.remoteAccess?.token || "",
      profileId,
    );
  }

  async function copyText(text: string): Promise<void> {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // clipboard not available
    }
  }

  // --- Docker ----------------------------------------------------------

  async function refreshDocker(): Promise<void> {
    setPayload((await (ctx.getApi() as CallableTransport).refreshDocker()) as StatePayload);
  }

  async function dockerShell(
    workspaceId: string,
    containerId: string,
    backendId?: string,
    contextName?: string,
  ): Promise<void> {
    if (!workspaceId || !containerId) return;
    setPayload(
      (await (ctx.getApi() as CallableTransport).openDockerSession({
        workspaceId,
        containerId,
        mode: "shell",
        backendId,
        contextName,
      })) as StatePayload,
    );
    ctx.activeViewId.value = `${workspaceId}:shell-${containerId}`;
  }

  async function dockerLogs(workspaceId: string, containerId: string): Promise<void> {
    if (!workspaceId || !containerId) return;
    setPayload(
      (await (ctx.getApi() as CallableTransport).openDockerSession({
        workspaceId,
        containerId,
        mode: "logs",
      })) as StatePayload,
    );
    ctx.activeViewId.value = `${workspaceId}:logs-${containerId}`;
  }

  async function dockerAction(
    action: string,
    workspaceId: string,
    containerId: string,
    backendId?: string,
    contextName?: string,
  ): Promise<void> {
    if (!workspaceId || !containerId) return;
    const cleanAction = action.replace("docker-", "");
    setPayload(
      (await (ctx.getApi() as CallableTransport).dockerAction({
        action: cleanAction,
        containerId,
        backendId,
        contextName,
      })) as StatePayload,
    );
  }

  async function dockerLogsOpen(
    sessionId: string,
    containerId: string,
    backendId: string,
    contextName: string,
    options?: { timestamps?: boolean; tail?: number | "all" },
  ): Promise<void> {
    await (ctx.getApi() as CallableTransport).dockerLogsOpen({
      sessionId,
      containerId,
      backendId,
      contextName,
      timestamps: options?.timestamps,
      tail: options?.tail,
    });
  }

  async function dockerLogsUpdate(
    sessionId: string,
    options: { timestamps?: boolean; tail?: number | "all" },
  ): Promise<boolean> {
    const r = (await (ctx.getApi() as CallableTransport).dockerLogsUpdate({ sessionId, ...options })) as {
      ok: boolean;
    };
    return !!r?.ok;
  }

  async function dockerLogsClose(sessionId: string): Promise<void> {
    await (ctx.getApi() as CallableTransport).dockerLogsClose({ sessionId });
  }

  async function dockerComposeAction(
    action: string,
    backendId: string,
    contextName: string,
    projectName: string,
  ): Promise<void> {
    setPayload(
      (await (ctx.getApi() as CallableTransport).dockerComposeAction({
        action,
        backendId,
        contextName,
        projectName,
      })) as StatePayload,
    );
  }

  async function dockerInspect(containerId: string, backendId: string, contextName: string): Promise<string> {
    return (await (ctx.getApi() as CallableTransport).dockerInspect({ containerId, backendId, contextName })) as string;
  }

  async function dockerTop(containerId: string, backendId: string, contextName: string): Promise<string> {
    return (await (ctx.getApi() as CallableTransport).dockerTop({ containerId, backendId, contextName })) as string;
  }

  async function dockerStats(
    containerId: string,
    backendId: string,
    contextName: string,
  ): Promise<{
    cpuPerc: string;
    memUsage: string;
    memPerc: string;
    netIO: string;
    blockIO: string;
    pids: string;
  } | null> {
    return (await (ctx.getApi() as CallableTransport).dockerStats({ containerId, backendId, contextName })) as {
      cpuPerc: string;
      memUsage: string;
      memPerc: string;
      netIO: string;
      blockIO: string;
      pids: string;
    } | null;
  }

  async function dockerImageInspect(imageId: string, backendId: string, contextName: string): Promise<string> {
    return (await (ctx.getApi() as CallableTransport).dockerImageInspect({
      resource: imageId,
      backendId,
      contextName,
    })) as string;
  }

  async function dockerVolumeInspect(volumeName: string, backendId: string, contextName: string): Promise<string> {
    return (await (ctx.getApi() as CallableTransport).dockerVolumeInspect({
      resource: volumeName,
      backendId,
      contextName,
    })) as string;
  }

  async function dockerNetworkInspect(networkId: string, backendId: string, contextName: string): Promise<string> {
    return (await (ctx.getApi() as CallableTransport).dockerNetworkInspect({
      resource: networkId,
      backendId,
      contextName,
    })) as string;
  }

  async function dockerImageRemove(
    imageId: string,
    backendId: string,
    contextName: string,
    force = false,
  ): Promise<void> {
    setPayload(
      (await (ctx.getApi() as CallableTransport).dockerImageRemove({
        resource: imageId,
        backendId,
        contextName,
        force,
      })) as StatePayload,
    );
  }

  async function dockerVolumeRemove(
    volumeName: string,
    backendId: string,
    contextName: string,
    force = false,
  ): Promise<void> {
    setPayload(
      (await (ctx.getApi() as CallableTransport).dockerVolumeRemove({
        resource: volumeName,
        backendId,
        contextName,
        force,
      })) as StatePayload,
    );
  }

  async function dockerNetworkRemove(networkId: string, backendId: string, contextName: string): Promise<void> {
    setPayload(
      (await (ctx.getApi() as CallableTransport).dockerNetworkRemove({
        resource: networkId,
        backendId,
        contextName,
      })) as StatePayload,
    );
  }

  async function dockerImagePull(reference: string, backendId: string, contextName: string): Promise<void> {
    setPayload(
      (await (ctx.getApi() as CallableTransport).dockerImagePull({
        resource: reference,
        backendId,
        contextName,
      })) as StatePayload,
    );
  }

  // ---------------------------------------------------------------------------
  // Prune actions. Each returns the PruneResult so the caller can show a toast
  // / dialog with the reclaimed-size and deleted-names. Payload is refreshed
  // server-side; we adopt it via setPayload (desktop only — on the remote slim
  // core the docker resource invalidation refetches the pane's detail instead).
  // ---------------------------------------------------------------------------
  async function dockerImagePrune(backendId: string, contextName: string, all: boolean): Promise<DockerPruneResult> {
    const r = (await (ctx.getApi() as CallableTransport).dockerImagePrune({ backendId, contextName, all })) as {
      payload: StatePayload;
      result: DockerPruneResult;
    };
    setPayload(r.payload);
    return r.result;
  }

  async function dockerVolumePrune(backendId: string, contextName: string): Promise<DockerPruneResult> {
    const r = (await (ctx.getApi() as CallableTransport).dockerVolumePrune({ backendId, contextName })) as {
      payload: StatePayload;
      result: DockerPruneResult;
    };
    setPayload(r.payload);
    return r.result;
  }

  async function dockerNetworkPrune(backendId: string, contextName: string): Promise<DockerPruneResult> {
    const r = (await (ctx.getApi() as CallableTransport).dockerNetworkPrune({ backendId, contextName })) as {
      payload: StatePayload;
      result: DockerPruneResult;
    };
    setPayload(r.payload);
    return r.result;
  }

  async function dockerBuilderPrune(backendId: string, contextName: string, all: boolean): Promise<DockerPruneResult> {
    const r = (await (ctx.getApi() as CallableTransport).dockerBuilderPrune({ backendId, contextName, all })) as {
      payload: StatePayload;
      result: DockerPruneResult;
    };
    setPayload(r.payload);
    return r.result;
  }

  async function dockerSystemDf(backendId?: string, contextName?: string): Promise<string> {
    return (await (ctx.getApi() as CallableTransport).dockerSystemDf({ backendId, contextName })) as string;
  }

  async function dockerVolumeList(
    volumeName: string,
    backendId: string,
    contextName: string,
    subPath: string,
  ): Promise<string> {
    return (await (ctx.getApi() as CallableTransport).dockerVolumeList({
      volumeName,
      backendId,
      contextName,
      subPath,
    })) as string;
  }

  async function dockerVolumeRead(
    volumeName: string,
    backendId: string,
    contextName: string,
    subPath: string,
  ): Promise<string> {
    return (await (ctx.getApi() as CallableTransport).dockerVolumeRead({
      volumeName,
      backendId,
      contextName,
      subPath,
    })) as string;
  }

  async function openLazydocker(workspaceId: string, backendId?: string): Promise<void> {
    if (!workspaceId) return;
    setPayload(
      (await (ctx.getApi() as CallableTransport).openLazydockerSession({
        workspaceId,
        backendId,
      })) as StatePayload,
    );
    ctx.activeViewId.value = `${workspaceId}:lazydocker`;
  }

  // --- Profile / settings ----------------------------------------------

  async function saveProfile(profile: unknown): Promise<void> {
    setPayload((await ctx.getApi().saveProfile(profile as Parameters<Transport["saveProfile"]>[0])) as StatePayload);
  }

  async function deleteProfile(profileId: string): Promise<void> {
    setPayload((await ctx.getApi().deleteProfile(profileId)) as StatePayload);
  }

  async function activateProfile(profileId: string): Promise<void> {
    await ctx.withSuppressedBroadcast(async () => {
      ctx.adoptPayload((await ctx.getApi().activateProfile(profileId)) as StatePayload);
    });
    // Use restored session/view from the backend payload rather than blindly
    // clearing. The backend now saves and restores lastActiveWorkspaceId/SessionId
    // into the slot, so the payload reflects the correct selection after switching.
    const newPayload = ctx.payload.value as AnyApi;
    // A remote client (a window attached to another desktop included) has no slot in the host's windowSlots.
    const windowId =
      typeof window !== "undefined" && !ctx.getApi().isRemote
        ? (window as AnyApi).strideterm?.startupFlags?.windowId
        : undefined;
    const slots = newPayload?.appState?.windowSlots as AnyApi[] | undefined;
    const mySlot = windowId && slots ? slots.find((s: AnyApi) => s.id === windowId) : null;
    const restoredSession = mySlot?.activeSessionId || "";
    adoptRestoredSession(ctx, restoredSession);
  }

  async function updateSettings(patch: TransportPayload<"updateSettings">): Promise<void> {
    setPayload((await (ctx.getApi() as CallableTransport).updateSettings(patch)) as StatePayload);
  }

  return {
    // Azure
    refreshAzure: azureApi.refresh,
    markAzurePrSeen: azureApi.markPrSeen,
    azureVote,
    azureResolveThread,
    azureReactivateThread,
    azureComment,
    openAzurePullRequest: azureApi.openPullRequest,
    deleteAzureConnection: azureApi.deleteConnection,
    saveAzureConnection: azureApi.saveConnection,
    // GitHub
    refreshGitHub: githubApi.refresh,
    markGitHubPrSeen: githubApi.markPrSeen,
    openGitHubPullRequest: githubApi.openPullRequest,
    githubComment,
    setGitHubFileViewed,
    setGitHubCommentReaction,
    setGitHubReviewThreadResolved,
    githubSubmitReview,
    deleteGitHubConnection: githubApi.deleteConnection,
    saveGitHubConnection: githubApi.saveConnection,
    refreshGitea: giteaApi.refresh,
    openGiteaPullRequest: giteaApi.openPullRequest,
    markGiteaPrSeen: giteaApi.markPrSeen,
    deleteGiteaConnection: giteaApi.deleteConnection,
    giteaRequest,
    // GitLab
    refreshGitLab: gitlabApi.refresh,
    markGitLabPrSeen: gitlabApi.markPrSeen,
    openGitLabPullRequest: gitlabApi.openPullRequest,
    deleteGitLabConnection: gitlabApi.deleteConnection,
    saveGitLabConnection: gitlabApi.saveConnection,
    gitlabComment,
    gitlabThreadStatus,
    gitlabReviewDecision,
    gitlabRerunCheck,
    gitlabCancelCheck,
    gitlabJobLog,
    gitlabOpenByReference,
    gitProviderForRemote,
    // Review bridge
    saveReviewBridgeDraft,
    deleteReviewBridgeDraft,
    queueReviewBridgeDraft,
    deleteReviewBridgeComment,
    createReviewBridgeDraftComment,
    syncReviewBridgePullRequest,
    syncGitHubInlineReview,
    reviewBridgeDeleteAllDrafts,
    reviewBridgeQueueAllDrafts,
    refreshReviewCheckout,
    rebaseReviewCheckout,
    pushReviewCheckout,
    pushAndPublishReview,
    gitlabSubmitReview,
    gitlabFinishReview,
    gitlabDiscardReview,
    isReviewGitBusy,
    // Agent prompts
    saveAgentPrompt,
    deleteAgentPrompt,
    resetAgentPrompts,
    // Remote access
    setRemoteMode,
    toggleRemoteAccess,
    regenerateRemoteToken,
    saveCustomPublicUrl,
    clearCustomPublicUrl,
    createCloudflareTunnel,
    stopCloudflareTunnel,
    refreshTunnel,
    pickLanUrl,
    getRemoteShareUrl,
    copyText,
    // Docker
    refreshDocker,
    dockerShell,
    dockerLogs,
    dockerAction,
    dockerLogsOpen,
    dockerLogsUpdate,
    dockerLogsClose,
    dockerComposeAction,
    dockerInspect,
    dockerTop,
    dockerStats,
    dockerImageInspect,
    dockerVolumeInspect,
    dockerNetworkInspect,
    dockerImageRemove,
    dockerVolumeRemove,
    dockerNetworkRemove,
    dockerImagePull,
    dockerImagePrune,
    dockerVolumePrune,
    dockerNetworkPrune,
    dockerBuilderPrune,
    dockerSystemDf,
    dockerVolumeList,
    dockerVolumeRead,
    openLazydocker,
    // Profile / settings
    saveProfile,
    deleteProfile,
    activateProfile,
    updateSettings,
  };
}
