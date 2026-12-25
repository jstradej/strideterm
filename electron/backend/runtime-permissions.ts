import type { AppState, NotificationSettings } from "../shared/types/state.js";
import type { TelegramManager } from "./telegram-manager.js";
import type { createApprovalAuditLogStore } from "./approval-audit-log-store.js";
import {
  type PermissionIdentity,
  type PendingPermission,
  PENDING_PERMISSION_TTL_MS,
  MAX_PENDING_PERMISSIONS,
  findWorkspace,
  type createSessionSignal,
} from "./runtime-utils.js";
import { createHash, randomUUID } from "node:crypto";
import { summarizePermissionRequestParts, decideAutoApprove } from "./notifications/auto-approve.js";
import { parseSessionId } from "./default-state.js";
import type { WorkspaceState } from "../shared/types/state.js";
import { formatWorkspaceDisplayName } from "../shared/workspace-display.js";
import { type ApprovalRecorded, APPROVAL_RECORDED_CHANNEL } from "../shared/approval-events.js";
import type { RuntimeSharedState } from "./runtime-shared-state.js";
import { getLogger } from "./logger.js";

const log = getLogger("runtime");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Untyped = any;

/** Values createRuntime creates after this module; each is read where the moved code reads it. */
export interface RuntimePermissionsLate {
  readonly sessionSignals: Map<string, ReturnType<typeof createSessionSignal>>;
  readonly displayTabTitle: (sessionId: string | null | undefined, title: string) => string;
}

export interface RuntimePermissionsCtx {
  late: RuntimePermissionsLate;
  getState: () => AppState;
  shared: RuntimeSharedState;
  getNotificationConfig: (state?: AppState) => NotificationSettings;
  approvalAuditLogStore: ReturnType<typeof createApprovalAuditLogStore>;
  telegramManager: TelegramManager;
  resolveProfileDisplayName: (profileId: string | undefined) => string;
}

export function createRuntimePermissions(ctx: RuntimePermissionsCtx) {
  const {
    late,
    getState,
    shared,
    getNotificationConfig,
    approvalAuditLogStore,
    telegramManager,
    resolveProfileDisplayName,
  } = ctx;
  // Parallel tools and subagents can finish while a different permission is still open.
  function matchesPermissionResult(identity: PermissionIdentity, payload: Record<string, unknown> = {}): boolean {
    if (identity.claudeSessionId && identity.claudeSessionId !== payload.session_id) return false;
    if (identity.promptId && identity.promptId !== (payload.prompt_id || payload.turn_id)) return false;
    if (identity.agentId !== (payload.agent_id || "")) return false;
    if (identity.toolName && identity.toolName !== payload.tool_name) return false;
    // The managed hook sends only a digest of compacted arguments, never the tool output.
    // AskUserQuestion can acquire the user's answers as part of its input.
    if (identity.fingerprint && identity.toolName !== "AskUserQuestion") {
      return identity.fingerprint === payload.strideterm_tool_fingerprint;
    }
    return true;
  }
  /**
   * Consume the summary parked by the `PermissionRequest` hook, if one belongs
   * to THIS event.
   *
   * Only `Notification:permission_prompt` may take one. Elicitations and
   * `agent_needs_input` share the `question` kind but are a different
   * question entirely, and lending them a `Bash: …` line from an unrelated
   * request is how a notification comes to describe something that is not
   * being asked.
   *
   * Matching uses every identity both events carry: Claude Code's own
   * `session_id` first, then `prompt_id` and `agent_id` to separate the turns
   * and the subagents inside it. The main agent and a subagent can have
   * permission requests outstanding at the same moment in ONE session, so
   * "newest wins" would routinely hand a notification the other one's tool.
   * Unless exactly one candidate is PROVEN — none contradicting, none left
   * over — nothing is claimed: the alert falls back to Claude's own sentence,
   * which is vague but never wrong.
   *
   * Entries are dropped once consumed (one summary, one alert) and once older
   * than PENDING_PERMISSION_TTL_MS.
   */
  function takePendingPermission(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    signal: any,
    hook: string,
    subtype: string,
    payload?: Record<string, unknown>,
  ): PendingPermission | undefined {
    const queue = (signal?.pendingPermissions || []) as PendingPermission[];
    if (!queue.length) return undefined;
    const now = Date.now();
    const fresh = queue.filter((entry) => now - entry.at <= PENDING_PERMISSION_TTL_MS);
    if (fresh.length !== queue.length) signal.pendingPermissions = fresh;
    if (hook !== "Notification" || subtype !== "permission_prompt") return undefined;
    if (!fresh.length) return undefined;

    const claudeSessionId = typeof payload?.session_id === "string" ? payload.session_id : "";
    const promptId = typeof payload?.prompt_id === "string" ? payload.prompt_id : "";
    const agentId = typeof payload?.agent_id === "string" ? payload.agent_id : "";

    // An entry that names a different Claude session provably belongs
    // elsewhere; one that names none can only answer a notification that names
    // none either.
    let candidates = fresh.filter((entry) => (entry.claudeSessionId || "") === claudeSessionId);
    // Narrow by the finer identities when the notification carries them, and
    // fail closed: a candidate that does not prove the same turn (or the same
    // subagent) is discarded rather than kept as a wider fallback.
    candidates = narrowPendingPermissions(candidates, promptId, (entry) => entry.promptId);
    candidates = narrowPendingPermissions(candidates, agentId, (entry) => entry.agentId);

    // Exactly one, or nothing. Guessing between two indistinguishable requests
    // — or reaching for one whose identity contradicts the notification's — is
    // how a notification comes to describe a command that is not the one being
    // asked about.
    if (candidates.length !== 1) {
      log.debug("permission summary not proven — using Claude's own message", {
        candidates: candidates.length,
        claudeSessionId,
        promptId,
        agentId,
      });
      return undefined;
    }
    const match = candidates[0];
    signal.pendingPermissions = fresh.filter((entry) => entry !== match);
    return match;
  }
  /**
   * Keep only the candidates whose `field` equals `value`.
   *
   * An empty `value` — the notification did not carry this identity at all —
   * leaves the list untouched: a comparison that cannot be made must not
   * decide anything.
   *
   * A non-empty `value` with no match empties the list, and that is the whole
   * point. Falling back to the unnarrowed candidates conflated "this side does
   * not say" with "the two sides say different things": one pending request
   * `(session=S, prompt=P1)` against a notification `(session=S, prompt=P2)`
   * survived the session filter, failed the prompt narrowing, was handed back
   * as the sole candidate and described P2 with P1's command. Same for a main
   * agent's request against a subagent notification whose own
   * `PermissionRequest` never arrived. A dropped hook or a subagent running
   * alongside makes that an ordinary state, so an unproven candidate is no
   * candidate: the caller then falls back to Claude's own sentence, which is
   * vague but never describes the wrong tool.
   */
  function narrowPendingPermissions(
    candidates: PendingPermission[],
    value: string,
    field: (entry: PendingPermission) => string,
  ): PendingPermission[] {
    if (!value) return candidates;
    return candidates.filter((entry) => field(entry) === value);
  }
  /** Drop a parked summary once its request has been answered for the user. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function dropPendingPermission(signal: any, requestId: string): void {
    if (!signal?.pendingPermissions) return;
    signal.pendingPermissions = (signal.pendingPermissions as PendingPermission[]).filter(
      (entry) => entry.requestId !== requestId,
    );
  }
  /**
   * An offer this instance has made but not yet committed, plus the offers it
   * already committed (so a retry answers identically instead of writing a
   * second audit row and firing a second notification).
   */
  interface PermissionOfferRecord {
    requestId: string;
    /** The delivery id `notify.mjs` minted for this hook run. */
    requestKey: string;
    /**
     * The delivery id as PRESENTED, empty when the script sent none. Kept
     * apart from `requestKey` (which falls back to a fresh uuid so the dedup
     * map always has a key) because the commit leg is checked against exactly
     * what the offer leg presented: "" must match "", and never a real id.
     */
    deliveryId: string;
    sessionId: string;
    toolName: string;
    /**
     * Digest of the tool name and its arguments. Two requests that share a
     * delivery id but not this are two different questions, and the second one
     * must never inherit the first one's decision.
     */
    fingerprint: string;
    /** The ownership token the offer was proven with; the commit must repeat it. */
    ownershipToken: string;
    summary: string;
    detail: string;
    claudeSessionId: string;
    promptId: string;
    agentId: string;
    reason: string;
    at: number;
    committed: boolean;
    /** The exact stdout document returned on commit, replayed for a retry. */
    output: Record<string, unknown> | null;
  }
  const permissionOffers = new Map<string, PermissionOfferRecord>();
  const permissionOffersByKey = new Map<string, string>();
  const PERMISSION_OFFER_TTL_MS = 10 * 60_000;
  const MAX_PERMISSION_OFFERS = 200;
  /**
   * Translate a `profileId` filter into the audit store's provider-column
   * filter, and drop it from the top level so the store never sees a key it
   * does not understand.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function withApprovalProfileFilter(filters: any = {}): Record<string, unknown> {
    const { profileId, ...rest } = filters || {};
    if (!profileId) return rest;
    return {
      ...rest,
      providerFilters: { ...(rest.providerFilters || {}), profile_id: String(profileId) },
    };
  }
  /**
   * What makes two permission requests the same request: the tool and the
   * exact arguments it was called with. Cheap, and the only thing the
   * `PermissionRequest` input offers — it carries no `tool_use_id`.
   */
  function permissionRequestFingerprint(toolName: string, toolInput: unknown): string {
    let serialized: string;
    try {
      serialized = JSON.stringify(toolInput ?? null) ?? "null";
    } catch {
      serialized = String(toolInput);
    }
    // JSON.stringify of the pair, so no tool name can spell out the start of
    // another one's arguments.
    return createHash("sha256")
      .update(JSON.stringify([toolName, serialized]))
      .digest("hex")
      .slice(0, 32);
  }
  /**
   * Throw away offers that have not been committed yet.
   *
   * An offer says "I would answer this, ask me again in a moment". Everything
   * that revokes the right to answer — the setting going off, the turn ending,
   * the panel closing — has to revoke the outstanding offers too, or a commit
   * arriving a second later would still be honoured against a world that no
   * longer permits it. Committed records are left alone: they are the replay
   * trail for a decision already issued, and `commitPermissionDecision()`
   * re-runs every guard before replaying one, so a stale trail cannot answer.
   */
  function discardPermissionOffers(match: (record: PermissionOfferRecord) => boolean, reason: string): void {
    for (const [requestId, record] of [...permissionOffers]) {
      if (record.committed || !match(record)) continue;
      permissionOffers.delete(requestId);
      if (permissionOffersByKey.get(record.requestKey) === requestId) {
        permissionOffersByKey.delete(record.requestKey);
      }
      log.debug("permission offer discarded", { requestId, sessionId: record.sessionId, reason });
    }
  }
  function prunePermissionOffers(now = Date.now()): void {
    for (const [requestId, record] of [...permissionOffers]) {
      if (now - record.at <= PERMISSION_OFFER_TTL_MS) continue;
      permissionOffers.delete(requestId);
      if (permissionOffersByKey.get(record.requestKey) === requestId) {
        permissionOffersByKey.delete(record.requestKey);
      }
    }
    while (permissionOffers.size > MAX_PERMISSION_OFFERS) {
      const oldest = permissionOffers.keys().next().value as string | undefined;
      if (!oldest) break;
      const record = permissionOffers.get(oldest);
      permissionOffers.delete(oldest);
      if (record && permissionOffersByKey.get(record.requestKey) === oldest) {
        permissionOffersByKey.delete(record.requestKey);
      }
    }
  }
  /**
   * PHASE 1 of Claude Code's `PermissionRequest` handshake — "would you answer
   * this?".
   *
   * Runs synchronously inside the notify-server request so the answer can go
   * back in the HTTP response. Returning null means "no opinion": the prompt
   * is shown to the user exactly as it would be without the hook.
   *
   * Nothing irreversible happens here, and that is the whole point. The hook
   * fans out to every strIDEterm registered for the project directory, and
   * `notify.mjs` only knows how many offered once every one of them has
   * replied. Writing the audit row, raising the Notification Center entry or
   * sending the Telegram message at this stage would record an approval that
   * arbitration may then throw away — which is exactly what "2 instances
   * answered, so nobody's decision is used" looks like from the log's side.
   *
   * Deliberately does NOT raise an alert either. A permission request may be
   * settled within milliseconds by a hook of the user's own, and alerting here
   * would pop a question nobody ever had to answer. The alert comes from the
   * `Notification:permission_prompt` Claude fires ~6 s later if the dialog is
   * still up — by which time this summary is waiting on the signal for it.
   */
  function offerPermissionDecision(event: {
    sessionId?: string;
    payload?: Record<string, unknown>;
  }): { requestId: string } | null {
    const sessionId = event.sessionId || "";
    const payload = event.payload || {};
    const toolName = typeof payload.tool_name === "string" ? payload.tool_name : "";
    const parts = summarizePermissionRequestParts(toolName, payload.tool_input);
    const claudeSessionId = typeof payload.session_id === "string" ? payload.session_id : "";
    const promptId = typeof payload.prompt_id === "string" ? payload.prompt_id : "";
    const agentId = typeof payload.agent_id === "string" ? payload.agent_id : "";
    // Identity of one hook DELIVERY, minted by notify.mjs and repeated on the
    // commit leg. A script too old to send one gets a fresh uuid here, which
    // costs it nothing but the (unused) ability to replay: what it must never
    // get is its `request_key`, which was `session_id|prompt_id` and therefore
    // the same value for every tool of one turn.
    const deliveryId = String(payload.strideterm_delivery_id || "");
    const requestKey = deliveryId || randomUUID();
    const fingerprint = permissionRequestFingerprint(toolName || "tool", payload.tool_input);

    prunePermissionOffers();

    const descriptor = sessionId ? parseSessionId(sessionId) : null;
    const signal = descriptor ? late.sessionSignals.get(sessionId) || null : null;

    // A previous CLI in the same PTY can still deliver a delayed hook.
    if (claudeSessionId && signal?.hookSessionId && claudeSessionId !== signal.hookSessionId) return null;

    // An earlier offer under this delivery id is only ever THIS request again:
    // same panel, same tool, same arguments. Anything else that reaches the
    // same key is a different question and starts with a clean identity — the
    // alternative is a second tool inheriting the first one's `allow`.
    const existingId = permissionOffersByKey.get(requestKey);
    const previous = existingId ? permissionOffers.get(existingId) : undefined;
    const isSameRequest = Boolean(
      previous &&
      previous.sessionId === sessionId &&
      previous.claudeSessionId === claudeSessionId &&
      previous.toolName === (toolName || "tool") &&
      previous.fingerprint === fingerprint,
    );
    const requestId: string = isSameRequest && previous ? previous.requestId : randomUUID();

    // Park the summary regardless of the decision: if we don't approve, the
    // permission_prompt that follows is exactly when the user needs to be told
    // WHAT is being asked. Keyed by requestId so a redelivery updates its own
    // entry instead of queueing a duplicate.
    if (signal) {
      const queue = (signal.pendingPermissions || []) as PendingPermission[];
      const deduped = queue.filter((entry) => entry.requestId !== requestId);
      deduped.push({
        toolName: toolName || "tool",
        fingerprint,
        summary: parts.summary,
        detail: parts.detail,
        requestId,
        requestKey,
        claudeSessionId,
        promptId,
        agentId,
        at: Date.now(),
      });
      signal.pendingPermissions = deduped.slice(-MAX_PENDING_PERMISSIONS);
    }

    const state = getState();
    const workspace = descriptor ? (findWorkspace(state, descriptor.workspaceId) as WorkspaceState | null) : null;

    // Ownership proof: the hook echoed back the token strIDEterm injected into
    // the PTY it spawned. Cwd routing alone cannot establish which panel — or
    // which installation — an agent belongs to.
    const presentedToken = typeof payload.strideterm_session_token === "string" ? payload.strideterm_session_token : "";
    const expectedToken = sessionId ? shared.sessionOwnershipTokens.get(sessionId) || "" : "";
    const ownershipProven = Boolean(expectedToken) && presentedToken === expectedToken;

    const decision = decideAutoApprove({
      enabled: getNotificationConfig(state).autoApprovePermissions === true,
      toolName,
      workspace: workspace ? { kind: workspace.kind, hasTask: Boolean(workspace.task) } : null,
      signal,
      ownershipProven,
    });

    if (!decision.approve) {
      // The quiet, normal case: Claude shows its prompt and the user answers
      // it. Debug-level, with the reason, so "why didn't it auto-approve?" has
      // an answer in the log rather than requiring a guess.
      log.debug("permission request not auto-approved", {
        sessionId,
        toolName,
        requestId,
        reason: decision.reason,
      });
      return null;
    }

    // Only NOW may a decision already taken be replayed. Every guard above —
    // the setting, the never-list, the workspace, the ownership token, the
    // active turn — has just been re-evaluated against the request in hand, so
    // a replay can never carry an old `allow` past a rule that would refuse
    // the new one.
    if (isSameRequest && previous?.committed) {
      log.debug("permission request already decided — replaying", { sessionId, requestId, requestKey });
      return previous.output ? { requestId } : null;
    }

    permissionOffers.set(requestId, {
      requestId,
      requestKey,
      deliveryId,
      sessionId,
      toolName: toolName || "tool",
      fingerprint,
      ownershipToken: expectedToken,
      summary: parts.summary,
      detail: parts.detail,
      claudeSessionId,
      promptId,
      agentId,
      reason: decision.reason,
      at: Date.now(),
      committed: false,
      output: null,
    });
    permissionOffersByKey.set(requestKey, requestId);
    log.debug("permission request offered", { sessionId, toolName, requestId, requestKey });
    return { requestId };
  }
  /**
   * PHASE 2 — `notify.mjs` counted the offers, this instance was the only one,
   * and the decision may now be issued.
   *
   * The commit is first proven to describe the offered request — same
   * session, same delivery id, same tool, same arguments — and only then are
   * all the offer's guards re-checked, against the state as it is NOW. Both
   * blocks run for a replayed commit too; see below.
   *
   * Only then is the audit row written, and it is a precondition rather than a
   * side-effect. An approval nobody can look up afterwards is exactly what
   * makes a bypass indefensible, so if the row cannot be written the prompt is
   * shown instead — the user loses convenience, never the trail.
   *
   * The row records `outcome: "decision-issued"`, not "approved". strIDEterm
   * knows it handed a decision to the hook's stdout; whether Claude Code acted
   * on it is not something any part of this flow observes, and a log that
   * claimed otherwise would be claiming knowledge it does not have.
   */
  function commitPermissionDecision(
    event: { sessionId?: string; payload?: Record<string, unknown> },
    requestId: string,
  ): Record<string, unknown> | null {
    prunePermissionOffers();
    const record = permissionOffers.get(requestId);
    if (!record) {
      log.debug("permission commit for an unknown or expired offer", { requestId });
      return null;
    }

    // The commit has to BE the request the offer was made for.
    //
    // A request id is a lookup key, not an identity: it says which offer to
    // read, and nothing about which question the stdout we are about to return
    // will answer. Without binding the two, a commit carrying an
    // `AskUserQuestion` payload could be answered out of a record written for
    // `Bash` — past the never-list, and audited as the Bash call it never was.
    // The generated notify.mjs builds both legs from one payload and does not
    // cross them, but "the only client is well behaved" is not a safety
    // boundary; this is.
    const commitPayload = event.payload || {};
    const commitToolName = typeof commitPayload.tool_name === "string" ? commitPayload.tool_name : "";
    const commitDeliveryId = String(commitPayload.strideterm_delivery_id || "");
    const commitFingerprint = permissionRequestFingerprint(commitToolName || "tool", commitPayload.tool_input);
    const currentProviderSession = late.sessionSignals.get(record.sessionId)?.hookSessionId;
    if (
      record.claudeSessionId !== (commitPayload.session_id || "") ||
      (currentProviderSession && record.claudeSessionId && currentProviderSession !== record.claudeSessionId)
    )
      return null;
    const mismatch =
      (event.sessionId || "") !== record.sessionId
        ? "session"
        : commitDeliveryId !== record.deliveryId
          ? "delivery"
          : (commitToolName || "tool") !== record.toolName
            ? "tool"
            : commitFingerprint !== record.fingerprint
              ? "input"
              : "";
    if (mismatch) {
      log.warn("permission commit does not describe the offered request", {
        requestId,
        sessionId: event.sessionId || "",
        toolName: commitToolName,
        mismatch,
      });
      return null;
    }

    const sessionId = record.sessionId;
    const descriptor = sessionId ? parseSessionId(sessionId) : null;
    const state = getState();
    const workspace = descriptor ? (findWorkspace(state, descriptor.workspaceId) as WorkspaceState | null) : null;

    // Re-validate before recording — and before replaying. The offer is a
    // statement about the world at the moment it was made, and the commit is a
    // separate round trip: the user may have unticked auto-approve, the turn
    // may have ended, the panel may have been closed. An offer nobody revoked
    // is not the same thing as an offer that is still valid, so every guard
    // runs again here — over the CURRENT state, not the one the offer was
    // written against. A committed record is no exception: re-issuing a stored
    // `allow` for a request the rules would now refuse is the same bypass as
    // issuing it fresh.
    const presentedToken =
      typeof commitPayload.strideterm_session_token === "string" ? commitPayload.strideterm_session_token : "";
    const expectedToken = sessionId ? shared.sessionOwnershipTokens.get(sessionId) || "" : "";
    const ownershipProven =
      Boolean(expectedToken) && presentedToken === expectedToken && expectedToken === record.ownershipToken;
    const recheck = decideAutoApprove({
      // Decided on the request in hand. It has just been proven identical to
      // the record — same session, delivery, tool and arguments — so the two
      // cannot disagree; reading it off the payload is what keeps that true
      // if the proof above is ever loosened.
      enabled: getNotificationConfig(state).autoApprovePermissions === true,
      toolName: commitToolName,
      workspace: workspace ? { kind: workspace.kind, hasTask: Boolean(workspace.task) } : null,
      signal: sessionId ? late.sessionSignals.get(sessionId) || null : null,
      ownershipProven,
    });
    if (!recheck.approve) {
      log.info("permission decision withdrawn before commit", {
        sessionId,
        requestId,
        toolName: record.toolName,
        reason: recheck.reason,
      });
      discardPermissionOffers((candidate) => candidate.requestId === requestId, `commit-${recheck.reason}`);
      return null;
    }

    // Idempotent replay, and only now: the guards above have just re-approved
    // this exact request, so what comes back is the same decision rather than
    // an old one waved through. No second audit row, no second Notification
    // Center entry, no second Telegram message — this is the "server wrote the
    // row and the socket died before the reply" case.
    if (record.committed) {
      log.debug("permission commit replayed", { requestId, requestKey: record.requestKey });
      return record.output;
    }

    const panel = workspace?.panels.find((entry) => entry.id === descriptor?.panelId) || null;
    const profileId = workspace?.profileId || "default";
    const workspaceName = formatWorkspaceDisplayName(workspace) || descriptor?.workspaceId || "";
    const panelTitle = panel?.title || descriptor?.panelId || "";

    const at = new Date().toISOString();
    const recorded = approvalAuditLogStore.logEntry({
      timestamp: at,
      workspaceId: descriptor?.workspaceId || "",
      sessionId,
      toolName: record.toolName,
      // Claude Code's own session id, so an approval can be found in the
      // agent transcript (~/.claude/projects/<project>/<session_id>.jsonl).
      claudeSessionId: record.claudeSessionId,
      decisionReason: record.reason,
      profileId,
      workspaceName,
      panelTitle,
      requestKey: record.requestKey,
      outcome: "decision-issued",
      operation: "auto-approve",
      category: "write",
      method: "HOOK",
      resourceType: "permission-request",
      resourceId: requestId,
      summary: record.summary,
      success: true,
      userInitiated: false,
    });
    if (!recorded) {
      log.warn("permission auto-approval blocked: audit write failed", {
        sessionId,
        toolName: record.toolName,
        requestId,
      });
      return null;
    }

    const output = { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } };
    record.committed = true;
    record.output = output;

    // No prompt will follow a decision we issued, so the parked summary would
    // only sit there waiting to decorate an unrelated question later.
    dropPendingPermission(late.sessionSignals.get(sessionId), requestId);

    log.info("permission decision issued", {
      sessionId,
      workspaceId: descriptor?.workspaceId || "",
      workspaceName,
      toolName: record.toolName,
      requestId,
      summary: record.summary,
    });

    // The audit row above is persisted and keeps the stored name.
    const displayedPanelTitle = late.displayTabTitle(sessionId, panelTitle);
    const approvalEvent: ApprovalRecorded = {
      requestId,
      workspaceId: descriptor?.workspaceId || "",
      viewId: sessionId,
      workspaceName,
      panelTitle: displayedPanelTitle,
      profileId,
      toolName: record.toolName,
      summary: record.summary,
      detail: record.detail,
      at,
    };
    shared.events.emit(APPROVAL_RECORDED_CHANNEL, approvalEvent);

    telegramManager
      .forwardAlert({
        alertId: requestId,
        workspaceId: descriptor?.workspaceId || "",
        panelId: descriptor?.panelId || "",
        workspaceName,
        panelTitle: displayedPanelTitle,
        kind: "auto_approved",
        urgency: "normal",
        title: "Approval sent",
        message: record.summary,
        workspaceProfileId: profileId,
        workspaceProfileName: resolveProfileDisplayName(profileId),
      })
      .catch((err) => {
        log.warn("telegram auto_approved forward failed", { requestId, err: (err as Error).message });
      });

    return output;
  }

  return {
    offerPermissionDecision,
    commitPermissionDecision,
    discardPermissionOffers,
    matchesPermissionResult,
    dropPendingPermission,
    takePendingPermission,
    api: {
      /**
       * Test hook: the `PermissionRequest` decision path. In production this is
       * reached only through the notify-server's `onDecision`, which needs a
       * live HTTP round-trip; the decision logic itself is worth testing without
       * one.
       */
      _handlePermissionRequestForTest(event: { sessionId?: string; payload?: Record<string, unknown> }) {
        const offer = offerPermissionDecision(event);
        if (!offer) return null;
        return commitPermissionDecision(event, offer.requestId);
      },
      /** Test hook: phase 1 only — an offer must have no observable side effects. */
      _offerPermissionDecisionForTest(event: { sessionId?: string; payload?: Record<string, unknown> }) {
        return offerPermissionDecision(event);
      },
      /** Test hook: phase 2, the leg that records and answers. */
      _commitPermissionDecisionForTest(
        event: { sessionId?: string; payload?: Record<string, unknown> },
        requestId: string,
      ) {
        return commitPermissionDecision(event, requestId);
      },
      /** Test hook: the approval audit store, so a failing write can be simulated. */
      _approvalAuditLogStoreForTest() {
        return approvalAuditLogStore;
      },
      /**
       * Read the permission auto-approval trail. Pure read, which is why the
       * remote transport is allowed to call it (GET /api/approvals/audit-log)
       * even though it may never FLIP the setting that produces the entries.
       *
       * `filters.profileId` narrows the answer to one profile, and the remote
       * server passes the profile its caller's session is bound to — the same
       * scoping the live `approval:recorded` event already applies. Over desktop
       * IPC the dock's Approvals tab passes the active profile; a call without one
       * answers for the whole installation.
       */
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      queryApprovalAuditLog(filters: any = {}) {
        return approvalAuditLogStore.query(withApprovalProfileFilter(filters));
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      getApprovalAuditStats(filters: any = {}) {
        return approvalAuditLogStore.getStats(withApprovalProfileFilter(filters));
      },
      /**
       * Delete rows from the approval trail — the user forgetting approvals they
       * have read, from the dock's Approvals tab.
       *
       * Reachable from desktop IPC only; there is deliberately no remote route.
       * The deletion itself is logged, because a trail that can be emptied
       * without leaving any mark is not much of a trail: the rows are gone, but
       * `strideterm.log` still says how many and when.
       */
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      deleteApprovalAuditEntries(payload: any = {}) {
        const { ids, all, ...rest } = payload || {};
        const scoped = withApprovalProfileFilter(rest);
        const deleted = approvalAuditLogStore.deleteEntries({
          ids,
          all: Boolean(all),
          providerFilters: scoped.providerFilters as Record<string, string> | undefined,
        });
        if (deleted > 0) {
          log.info("approval audit rows deleted", {
            deleted,
            scope: all ? "all" : "selection",
            profileId: rest?.profileId || "",
          });
        }
        return { deleted };
      },
    },
  };
}
