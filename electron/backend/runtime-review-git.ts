import { createReviewGitService, isReviewGitGrantLive } from "./review-git/service.js";
import { createReviewGitBroker } from "./review-git/broker.js";
import { detectReviewAgentPanel } from "./review-bridge-agent-launch.js";
import type { ReviewGitStart, PrepareReviewPrAction, ReviewPrActionConfirm } from "./ipc-schemas.js";
import type { RuntimeSharedState } from "./runtime-shared-state.js";
import type { AppState } from "../shared/types/state.js";
import type { RuntimeDependencies } from "./runtime-context.js";
import { getLogger } from "./logger.js";

const log = getLogger("runtime");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Untyped = any;

export interface RuntimeReviewGitCtx {
  gitea: Untyped;
  refreshGitea: () => Promise<unknown>;
  getState: () => AppState;
  azure: Untyped;
  github: Untyped;
  gitlab: Untyped;
  reviewBridgeStore: Untyped;
  refreshGit: (
    projectId?: string | null,
    options?: { useCache?: boolean; force?: boolean; rootPath?: string },
  ) => Promise<Untyped>;
  refreshAzure: () => Promise<unknown>;
  refreshGitHub: () => Promise<unknown>;
  refreshGitLab: () => Promise<unknown>;
  broadcastState: () => void;
  shared: RuntimeSharedState;
  auditLogStore: Untyped;
  githubAuditLogStore: Untyped;
  gitlabAuditLogStore: Untyped;
  giteaAuditLogStore: Untyped;
  gitAuditLogStore: Untyped;
  dependencies: RuntimeDependencies;
  assertWorkspaceInViewerProfile: (workspaceId: string, windowId: string | undefined) => void;
  getWindowProfileId: (windowId: string | undefined) => string | null;
}

export function createRuntimeReviewGit(ctx: RuntimeReviewGitCtx) {
  const {
    gitea,
    refreshGitea,
    getState,
    azure,
    github,
    gitlab,
    reviewBridgeStore,
    refreshGit,
    refreshAzure,
    refreshGitHub,
    refreshGitLab,
    broadcastState,
    shared,
    auditLogStore,
    githubAuditLogStore,
    gitlabAuditLogStore,
    giteaAuditLogStore,
    gitAuditLogStore,
    dependencies,
    assertWorkspaceInViewerProfile,
    getWindowProfileId,
  } = ctx;
  // Review Git: one state-based flow for the UI and the agents' MCP tools.
  // Operations answer at once and report by event / payload; the broker is the
  // loopback door the review MCP server uses, scoped by per-tab capability.
  const reviewGitService = createReviewGitService({
    gitea,
    refreshGitea,
    getState,
    azure,
    github,
    gitlab,
    reviewBridgeStore,
    refreshGit: (workspaceId) => refreshGit(workspaceId ?? null),
    refreshAzure,
    refreshGitHub,
    refreshGitLab,
    broadcastState,
    emit: (channel, payload) => shared.events.emit(channel, payload),
    auditStores: {
      azure: auditLogStore,
      github: githubAuditLogStore,
      gitlab: gitlabAuditLogStore,
      gitea: giteaAuditLogStore,
      system: gitAuditLogStore,
    },
    log,
  });
  shared.reviewGitBroker = (dependencies.createReviewGitBroker || createReviewGitBroker)({
    service: reviewGitService,
    prActions: () => shared.reviewPrActionService,
    isGrantLive: (grant) =>
      isReviewGitGrantLive({
        state: getState(),
        grant,
        session: shared.sessionsForSshMcp?.sessions.get(grant.sessionId),
        agentFor: detectReviewAgentPanel,
        identityKeyFor: (workspace) => reviewGitService.identityKeyFor(workspace),
      }),
  });

  return {
    reviewGitService,
    api: {
      /**
       * Start a review Git operation (refresh, rebase, push, force push,
       * push-and-publish). Validates and authorizes synchronously — a throw is an
       * immediate error toast — then returns an operation id at once: the work can
       * outlast the 30 s a remote request may take to start answering, and it must
       * not depend on the caller afterwards. The outcome arrives as
       * `review-git:operation` and in the payload's `reviewGit`.
       */
      async startReviewGitOperation(input: ReviewGitStart, windowId?: string) {
        assertWorkspaceInViewerProfile(input.workspaceId, windowId);
        const workspace = getState().workspaces.find((item) => item.id === input.workspaceId);
        if (!workspace) throw new Error("Review workspace not found.");
        return reviewGitService.start(
          {
            kind: input.kind,
            workspaceId: input.workspaceId,
            confirmation: input.confirmation,
            idempotencyKey: input.idempotencyKey,
            review: input.review,
          },
          { profileId: workspace.profileId || "default", requester: { source: "ui" } },
        );
      },
      async prepareReviewPrAction(input: PrepareReviewPrAction, windowId?: string) {
        const profileId = getWindowProfileId(windowId);
        if (!windowId || !profileId || !shared.reviewPrActionService) {
          throw new Error("Pull request actions require an authenticated application client.");
        }
        const assertTarget = () => {
          if (getWindowProfileId(windowId) !== profileId) throw new Error("The calling profile changed.");
          assertWorkspaceInViewerProfile(input.workspaceId, windowId);
          const workspace = getState().workspaces.find((item) => item.id === input.workspaceId);
          const review = workspace?.review;
          if ((review?.provider !== "github" && review?.provider !== "gitea") || review.prKey !== input.prKey) {
            throw new Error("The pull request for this workspace changed.");
          }
        };
        assertTarget();
        if (input.action) {
          await shared.reviewPrActionService.prepareUserProposal(
            input.action,
            input.options || {},
            input.workspaceId,
            profileId,
            assertTarget,
          );
          return { proposed: true } as const;
        }
        const snapshot = await shared.reviewPrActionService.inspect(input.workspaceId, profileId);
        assertTarget();
        return { snapshot };
      },
      async confirmReviewPrAction(input: ReviewPrActionConfirm, windowId?: string) {
        if (!windowId) throw new Error("Pull request approval requires an authenticated application client.");
        const viewerProfile = getWindowProfileId(windowId);
        if (!viewerProfile) throw new Error("The calling profile is no longer available.");
        const pending = shared.reviewPrActionService?.proposalForConfirmation(input.proposalId);
        if (!pending) {
          const existing = shared.reviewPrActionService?.lookupProposalAccess(input.proposalId, viewerProfile);
          if (existing?.operationId) return { status: "started", operationId: existing.operationId };
          if (existing?.status === "confirming") return { status: "starting" };
          if (existing?.status === "expired" || existing?.status === "stale") return { status: "expired" };
          if (existing?.status === "rejected") return { status: "rejected" };
          throw new Error("The pull request action proposal is unavailable or expired.");
        }
        assertWorkspaceInViewerProfile(pending.workspaceId, windowId);
        if (pending.profileId !== viewerProfile) throw new Error("Cross-profile refused.");
        if (getWindowProfileId(windowId) !== pending.profileId) throw new Error("The calling profile changed.");
        return shared.reviewPrActionService!.confirm(input, viewerProfile, windowId);
      },
    },
  };
}
