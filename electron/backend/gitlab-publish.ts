/**
 * GitLab publication of local review drafts (plan §5.8).
 *
 * Two modes, both journalled in the review bridge store (`publish_operations`, SQLite) after EVERY step so a
 * crash or a lost answer never loses what was already created on GitLab:
 *
 *  - {@link publishQueuedDrafts} ("Publish only" / "Push & publish"): every queued draft is sent on its own
 *    (`POST discussions` or a reply). The remote ids are persisted as a receipt the moment GitLab answers. An
 *    inline draft whose pinned diff identity no longer matches the MR's current `diff_refs` is NOT sent
 *    ("needs anchor"); it is never moved to another version silently. A timeout or network error after the
 *    request left is never retried: the item becomes "verify on GitLab" with a link, and the next attempt first
 *    looks for a note of ours with the same body posted after the send time. A find is a hint for the user, not
 *    proof, and blocks the automatic re-send.
 *  - {@link submitReview} ("Send as review"): `POST draft_notes` per item, then ONE `bulk_publish` with our
 *    ids spelled out (never "all": pending draft notes made on the GitLab web UI stay untouched), then an
 *    optional `approve { sha }` as a separate step with its own result (it is not atomic with the publication).
 *    {@link finishReview} / {@link discardReview} are what the user may choose after an interruption; draft
 *    notes are never deleted automatically.
 *
 * Everything for one `connectionId:prKey` runs through one FIFO queue (`shared/recovery-queue.ts`).
 * Comment bodies are stored in the journal (they are the user's own drafts, already in this database) but never
 * logged or put into error messages.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- GitLab responses are open-ended JSON */
import { randomUUID } from "node:crypto";
import { createRecoveryQueue } from "./shared/recovery-queue.js";
import { isGitLabRequestError, type GitLabApi, type GitLabPosition } from "./gitlab-api.js";
import {
  anchorMatchesDiffRefs,
  diffRefsFromVersion,
  hasDiffRefs,
  positionForGitLabAnchor,
  type GitLabApiDiffFile,
} from "./gitlab-anchor.js";
import { gitlabVersionFeatures, parseGitLabPrKey } from "./gitlab-utils.js";
import { isGitLabDraftAnchor, staleAnchorError } from "../shared/review-draft-anchor.js";
import type { GitLabDraftAnchor, GitLabPublishItemState } from "../shared/gitlab-types.js";
import type { StoredPublishOperation } from "./review-bridge-store.js";

// ---------------------------------------------------------------------------
// Public shapes
// ---------------------------------------------------------------------------

export type GitLabReviewPublishDecision = "none" | "approve" | "request_changes" | "reviewed";

export interface GitLabPublishItem {
  commentKey: string;
  draftId: string;
  kind: "general" | "inline" | "reply";
  /** `path:line` for an inline item; empty otherwise. */
  location: string;
  /** The draft text (journalled so a recovery can recognise the note; never logged). */
  body: string;
  state: GitLabPublishItemState;
  /** Receipt: the discussion / note GitLab answered with. */
  discussionId?: string;
  noteId?: string;
  /** Send as review: the pending draft note we created (deleted or published by us only). */
  draftNoteId?: number;
  /** For a reply: the discussion it answers. */
  inReplyToDiscussionId?: string;
  /** When the request left (ISO). A lost answer is looked for after this time. */
  sentAt?: string;
  /** The original request when this operation was stopped by an unresolved earlier send. */
  earlierSend?: { asDraft: boolean; body: string };
  /** A link a person can open to check the outcome. */
  url?: string;
  message?: string;
  /**
   * Send as review: what is needed to put the draft back into the local queue if the review is discarded (the store
   * drops the local draft once its draft note exists). Journalled with the text, never logged.
   */
  restore?: { filePath?: string; lineNumber?: number; lineSide?: "old" | "new"; anchor?: unknown };
  /** Discard put the local draft back already (so a retried discard does not duplicate it). */
  restored?: boolean;
  /** "verify-on-gitlab": a note of ours with the same body was found there. */
  candidate?: { discussionId: string; noteId: string; url: string };
}

export interface GitLabPublishStepResult {
  state: "pending" | "published" | "verify-on-gitlab" | "failed" | "skipped" | "done";
  message?: string;
}

export interface GitLabPublishOperationRecord extends StoredPublishOperation {
  kind: "publish" | "send-as-review";
  state: "running" | "needs-attention" | "done";
  webUrl: string;
  items: GitLabPublishItem[];
  /** Send as review only. */
  decision?: GitLabReviewPublishDecision;
  expectedSha?: string;
  note?: string;
  bulk?: GitLabPublishStepResult;
  approve?: GitLabPublishStepResult;
  error?: string;
}

/** What a publish action answers with (and what the review-git operation result carries). */
export interface GitLabPublishResult {
  operationId: string;
  kind: GitLabPublishOperationRecord["kind"];
  state: GitLabPublishOperationRecord["state"];
  items: GitLabPublishItem[];
  /** Comment keys that are on GitLab (published, or in the published review). */
  published: string[];
  failed: Array<{ commentKey: string; error: string; state: GitLabPublishItemState; url?: string }>;
  bulk?: GitLabPublishStepResult;
  approve?: GitLabPublishStepResult;
  webUrl: string;
}

export interface GitLabPublishStore {
  syncPendingDrafts(
    prKey: string,
    publishDraft: (entry: Record<string, unknown>) => Promise<unknown>,
  ): Promise<unknown>;
  savePublishOperation(record: StoredPublishOperation): Promise<void>;
  getPublishOperation(operationId: string): StoredPublishOperation | null;
  listPublishOperations(prKey: string): StoredPublishOperation[];
  /** Used by discard to put a draft back; the review bridge store provides it. */
  createDraftComment?(input: Record<string, unknown>): Promise<unknown>;
}

export interface GitLabPublishDeps {
  api: GitLabApi;
  resolveConnectionAndToken: (connectionId: string) => {
    connection: {
      id: string;
      apiBaseUrl: string;
      profileId?: string;
      capabilities?: { requestChanges?: string } | null;
      /** The server version learnt at verification; decides whether `bulk_publish` is known to honour `ids`. */
      server?: { version?: string } | null;
    };
    token: string;
  };
  now: () => number;
}

/** An item the publisher decided not to send, or could not finish: its state and receipt are already journalled. */
export class GitLabPublishItemError extends Error {
  constructor(
    readonly state: GitLabPublishItemState,
    message: string,
    readonly url?: string,
  ) {
    super(message);
    this.name = "GitLabPublishItemError";
  }
}

// ---------------------------------------------------------------------------
// Plumbing
// ---------------------------------------------------------------------------

const queue = createRecoveryQueue();
/** Operations running in THIS process; a journalled "running" operation that is not here was interrupted. */
const activeOperations = new Set<string>();
/** The hint window: a note we posted may carry a timestamp a little before our own clock's send time. */
const SENT_AT_TOLERANCE_MS = 60_000;

const queueKey = (connectionId: string, prKey: string) => `${connectionId}:${prKey}`;

interface Resolved {
  api: GitLabApi;
  connection: ReturnType<GitLabPublishDeps["resolveConnectionAndToken"]>["connection"];
  token: string;
  prKey: string;
  projectId: number;
  iid: number;
  now: () => number;
}

function resolve(deps: GitLabPublishDeps, prKey: string, callerProfileId?: string): Resolved {
  const parsed = parseGitLabPrKey(prKey);
  if (!parsed) throw new Error(`"${prKey}" is not a GitLab merge request key.`);
  const { connection, token } = deps.resolveConnectionAndToken(parsed.connectionId);
  const owner = connection.profileId || "default";
  if (callerProfileId && owner !== callerProfileId) {
    throw new Error(
      `Cross-profile refused: connection ${connection.id} is in profile ${owner}, the caller is in ${callerProfileId}.`,
    );
  }
  return { api: deps.api, connection, token, prKey, projectId: parsed.projectId, iid: parsed.iid, now: deps.now };
}

/** A send whose outcome is unknown: the request may have been processed even though no answer came back. */
export function isAmbiguousSendError(error: unknown): boolean {
  if (!isGitLabRequestError(error)) return true;
  return error.status === 0 || error.status >= 500;
}

const errorText = (error: unknown, fallback: string): string =>
  error instanceof Error && error.message ? error.message : fallback;

const noteUrl = (webUrl: string, noteId: string | undefined): string =>
  webUrl ? `${webUrl}${noteId ? `#note_${noteId}` : ""}` : "";

function itemFromEntry(entry: Record<string, unknown>): GitLabPublishItem {
  const comment = (entry.comment || {}) as {
    filePath?: string;
    lineNumber?: number;
    lineSide?: "old" | "new";
    anchor?: unknown;
  };
  const discussionId = entry.remoteThreadId == null ? "" : String(entry.remoteThreadId);
  const kind = discussionId ? "reply" : comment.filePath ? "inline" : "general";
  return {
    commentKey: String(entry.commentKey || ""),
    draftId: String(entry.draftId || ""),
    kind,
    location: comment.filePath ? `${comment.filePath}${comment.lineNumber ? `:${comment.lineNumber}` : ""}` : "",
    body: String(entry.body ?? ""),
    state: "pending",
    ...(discussionId ? { inReplyToDiscussionId: discussionId } : {}),
    ...(comment.filePath
      ? {
          restore: {
            filePath: comment.filePath,
            ...(comment.lineNumber ? { lineNumber: comment.lineNumber } : {}),
            ...(comment.lineSide ? { lineSide: comment.lineSide } : {}),
            ...(comment.anchor ? { anchor: comment.anchor } : {}),
          },
        }
      : {}),
  };
}

/** The anchor to send, or the reason the item must not be sent. Pure: shared by both modes. */
function checkAnchor(
  item: GitLabPublishItem,
  entry: Record<string, unknown>,
  refs: ReturnType<typeof diffRefsFromVersion>,
  versionBehind = false,
): { anchor: GitLabDraftAnchor } | { state: GitLabPublishItemState; message: string } | null {
  if (item.kind !== "inline") return null;
  const comment = (entry.comment || {}) as {
    anchor?: unknown;
    anchorStale?: boolean;
    filePath?: string;
    lineNumber?: number;
  };
  const stale = staleAnchorError(comment);
  if (stale) return { state: "needs-anchor", message: stale };
  if (!isGitLabDraftAnchor(comment.anchor)) {
    return {
      state: "needs-anchor",
      message: `The inline comment on ${item.location} has no valid GitLab anchor (it must be anchored to the current diff). Re-add it on the current diff.`,
    };
  }
  if (!hasDiffRefs(refs)) {
    return { state: "failed", message: "GitLab is still preparing the diff; try again in a moment." };
  }
  if (versionBehind) {
    // After a push GitLab computes the versions asynchronously: `versions[0]` may still be the old one while the
    // MR already points at a new head. An anchor equal to that old version is not on the current diff.
    return {
      state: "needs-anchor",
      message:
        "GitLab has not finished preparing the diff of the latest push, so this comment cannot be matched to the current version. It was not sent; wait a moment, then re-add it on the current diff.",
    };
  }
  if (!anchorMatchesDiffRefs(comment.anchor, refs)) {
    return {
      state: "needs-anchor",
      message:
        "The merge request changed since this comment was anchored (new commits). It was not sent; re-add it on the current diff and confirm it.",
    };
  }
  return { anchor: comment.anchor };
}

/** A pre-send failure must not hide an earlier write whose result is still unknown. */
function previousUncertainItem(store: GitLabPublishStore, prKey: string, commentKey: string) {
  for (const op of store.listPublishOperations(prKey)) {
    const { items, kind } = op as Partial<GitLabPublishOperationRecord>;
    const found = items?.find((candidate) => candidate.commentKey === commentKey);
    if (found?.sentAt && (found.state === "verify-on-gitlab" || found.state === "pending")) {
      return { item: found, kind };
    }
    if (found?.sentAt || found?.state === "published" || found?.state === "draft-created") return null;
  }
  return null;
}

/** A note of ours, with this body, that appeared after the send time. A HINT for the user, never proof. */
async function findOwnNote(
  r: Resolved,
  item: GitLabPublishItem,
  webUrl: string,
): Promise<{ discussionId: string; noteId: string; url: string } | null> {
  const [me, discussions] = await Promise.all([
    r.api.getCurrentUser(r.connection, r.token),
    r.api.listDiscussions(r.connection, r.token, r.projectId, r.iid),
  ]);
  if (!me?.id) throw new Error("GitLab did not identify this connection's account.");
  const since = Date.parse(item.sentAt || "") - SENT_AT_TOLERANCE_MS;
  const wanted = item.body.trim();
  for (const discussion of discussions.items) {
    for (const note of (discussion?.notes || []) as Array<Record<string, any>>) {
      if (note.system === true) continue;
      if (String(note.author?.id ?? "") !== String(me.id)) continue;
      if (String(note.body ?? "").trim() !== wanted) continue;
      if (Number.isFinite(since) && Date.parse(String(note.created_at || "")) < since) continue;
      const noteId = String(note.id ?? "");
      return { discussionId: String(discussion.id ?? ""), noteId, url: noteUrl(webUrl, noteId) };
    }
  }
  if (discussions.partial) throw new Error("GitLab did not return every discussion.");
  return null;
}

/** Check the original text and both destinations when a previous review draft may have reached GitLab. */
async function earlierSendProblem(r: Resolved, store: GitLabPublishStore, item: GitLabPublishItem, webUrl: string) {
  const previous = previousUncertainItem(store, r.prKey, item.commentKey);
  if (!previous) return null;
  item.sentAt = previous.item.sentAt;
  const original = previous.item.earlierSend ?? {
    asDraft: previous.kind === "send-as-review",
    body: previous.item.body,
  };
  item.earlierSend = original;
  try {
    const found = await findOwnNote(r, { ...previous.item, body: original.body }, webUrl);
    if (found) {
      item.candidate = found;
      return {
        url: found.url,
        message:
          "A note of yours with the same text already exists on the merge request. Check it there; if it is this comment, delete this draft, otherwise delete the note on GitLab and publish again.",
      };
    }
    if (original.asDraft) {
      const drafts = await r.api.listDraftNotes(r.connection, r.token, r.projectId, r.iid);
      if (drafts.items.some((draft) => String(draft.note || "").trim() === original.body.trim())) {
        return {
          url: webUrl,
          message:
            "A matching draft note already exists on GitLab. Check pending draft notes on the merge request before sending again.",
        };
      }
      if (drafts.partial) throw new Error("GitLab did not return every draft note.");
    }
  } catch (error) {
    return {
      url: previous.item.url || webUrl,
      message: `Could not check GitLab for the earlier attempt (${errorText(error, "request failed")}); nothing was sent again.`,
    };
  }
  delete item.sentAt;
  delete item.earlierSend;
  return null;
}

async function readFresh(r: Resolved): Promise<{
  mr: Record<string, any>;
  refs: ReturnType<typeof diffRefsFromVersion>;
  /** The newest version's head is not the MR's head yet (GitLab is still computing the new version). */
  versionBehind: boolean;
  webUrl: string;
  getPosition: (_anchor: GitLabDraftAnchor) => Promise<GitLabPosition>;
}> {
  const mr = await r.api.getMergeRequest(r.connection, r.token, r.projectId, r.iid);
  const versions = await r.api.listVersions(r.connection, r.token, r.projectId, r.iid);
  const refs = diffRefsFromVersion(versions[0]);
  const versionBehind = Boolean(mr?.sha) && hasDiffRefs(refs) && refs.headSha !== String(mr.sha);
  let versionFiles: Promise<GitLabApiDiffFile[]> | undefined;
  const getPosition = async (anchor: GitLabDraftAnchor) => {
    if (!anchor.lineRange) return positionForGitLabAnchor(anchor);
    versionFiles ??= r.api
      .getVersion(r.connection, r.token, r.projectId, r.iid, versions[0].id)
      .then((version) => version?.diffs || []);
    return positionForGitLabAnchor(anchor, await versionFiles);
  };
  return { mr, refs, versionBehind, webUrl: String(mr?.web_url || ""), getPosition };
}

function newRecord(
  kind: GitLabPublishOperationRecord["kind"],
  prKey: string,
  webUrl: string,
  now: number,
): GitLabPublishOperationRecord {
  const at = new Date(now).toISOString();
  return {
    operationId: randomUUID(),
    prKey,
    kind,
    state: "running",
    createdAt: at,
    updatedAt: at,
    webUrl,
    items: [],
  };
}

async function persist(store: GitLabPublishStore, record: GitLabPublishOperationRecord, now: number): Promise<void> {
  record.updatedAt = new Date(now).toISOString();
  await store.savePublishOperation(record);
}

function resultOf(record: GitLabPublishOperationRecord): GitLabPublishResult {
  // A draft note waiting for the review's bulk publication is in progress, not a failure.
  const waiting = (item: GitLabPublishItem) => record.kind === "send-as-review" && item.state === "draft-created";
  return {
    operationId: record.operationId,
    kind: record.kind,
    state: record.state,
    items: record.items,
    published: record.items.filter((item) => item.state === "published").map((item) => item.commentKey),
    failed: record.items
      .filter((item) => item.state !== "published" && !waiting(item))
      .map((item) => ({
        commentKey: item.commentKey,
        error: item.message || "Not published.",
        state: item.state,
        ...(item.url ? { url: item.url } : {}),
      })),
    ...(record.bulk ? { bulk: record.bulk } : {}),
    ...(record.approve ? { approve: record.approve } : {}),
    webUrl: record.webUrl,
  };
}

// ---------------------------------------------------------------------------
// Publish only / Push & publish
// ---------------------------------------------------------------------------

export async function publishQueuedDrafts(
  deps: GitLabPublishDeps,
  store: GitLabPublishStore,
  input: { prKey: string; callerProfileId?: string },
): Promise<GitLabPublishResult> {
  const r = resolve(deps, input.prKey, input.callerProfileId);
  return queue.run(queueKey(r.connection.id, r.prKey), async () => {
    // Fresh read BEFORE anything is claimed or sent: an unreadable MR leaves every draft queued.
    const { refs, versionBehind, webUrl, getPosition } = await readFresh(r);
    const record = newRecord("publish", r.prKey, webUrl, r.now());
    activeOperations.add(record.operationId);
    try {
      await persist(store, record, r.now());
      await store.syncPendingDrafts(r.prKey, async (entry) => {
        const item = itemFromEntry(entry);
        record.items.push(item);
        const save = () => persist(store, record, r.now());
        const fail = async (state: GitLabPublishItemState, message: string, url?: string): Promise<never> => {
          item.state = state;
          item.message = message;
          if (url) item.url = url;
          await save();
          throw new GitLabPublishItemError(state, message, url);
        };

        const earlier = await earlierSendProblem(r, store, item, webUrl);
        if (earlier) return fail("verify-on-gitlab", earlier.message, earlier.url);

        const checked = checkAnchor(item, entry, refs, versionBehind);
        if (checked && "state" in checked) return fail(checked.state, checked.message);
        const position = checked
          ? await getPosition(checked.anchor).catch((error: unknown) =>
              fail("failed", errorText(error, "Could not read the GitLab diff for this comment.")),
            )
          : undefined;

        item.sentAt = new Date(r.now()).toISOString();
        item.state = "pending";
        await save(); // the send time is journalled before the request leaves
        try {
          let result: Record<string, any>;
          if (item.kind === "reply") {
            result = await r.api.replyToDiscussion(
              r.connection,
              r.token,
              r.projectId,
              r.iid,
              item.inReplyToDiscussionId as string,
              item.body,
            );
            item.discussionId = item.inReplyToDiscussionId;
            item.noteId = String(result?.id ?? "");
          } else if (position) {
            result = await r.api.createDiscussion(r.connection, r.token, r.projectId, r.iid, {
              body: item.body,
              position,
            });
            item.discussionId = String(result?.id ?? "");
            item.noteId = String(result?.notes?.[0]?.id ?? "");
          } else {
            result = await r.api.createDiscussion(r.connection, r.token, r.projectId, r.iid, { body: item.body });
            item.discussionId = String(result?.id ?? "");
            item.noteId = String(result?.notes?.[0]?.id ?? "");
          }
        } catch (error) {
          if (isAmbiguousSendError(error)) {
            return fail(
              "verify-on-gitlab",
              `The answer from GitLab was lost (${errorText(error, "no answer")}). The comment may already be on the merge request; it was not sent again. Check it there before publishing again.`,
              webUrl,
            );
          }
          return fail("failed", errorText(error, "GitLab refused the comment."));
        }
        // Receipt FIRST (before the store drops the local draft): a crash now cannot make the comment look unsent.
        item.state = "published";
        item.url = noteUrl(webUrl, item.noteId);
        delete item.message;
        await save();
        return { publishedAt: new Date(r.now()).toISOString(), threadId: item.discussionId };
      });
      record.state = "done";
    } catch (error) {
      record.state = "needs-attention";
      record.error = errorText(error, "Publishing failed.");
      await persist(store, record, r.now());
      throw error;
    } finally {
      activeOperations.delete(record.operationId);
    }
    await persist(store, record, r.now());
    return resultOf(record);
  });
}

// ---------------------------------------------------------------------------
// Send as review
// ---------------------------------------------------------------------------

export interface SubmitReviewInput {
  prKey: string;
  callerProfileId?: string;
  decision: GitLabReviewPublishDecision;
  /** The MR head the reviewer looked at; sent to `approve` and compared before anything is created. */
  expectedSha: string;
  /** Optional review summary (the `note` of bulk_publish). */
  note?: string;
}

const unfinished = (op: StoredPublishOperation): op is GitLabPublishOperationRecord =>
  op.kind === "send-as-review" && op.state !== "done";

const hasPendingDraftNotes = (op: GitLabPublishOperationRecord): boolean =>
  op.items.some((item) => item.state === "draft-created");

/** A journalled "running" operation of an earlier process is interrupted: say so, so it is offered for recovery. */
async function reconcile(store: GitLabPublishStore, prKey: string, now: number): Promise<void> {
  for (const op of store.listPublishOperations(prKey)) {
    if (op.state === "running" && !activeOperations.has(op.operationId)) {
      await persist(store, { ...(op as GitLabPublishOperationRecord), state: "needs-attention" }, now);
    }
  }
}

/** The review operations of this MR that were not finished and still hold draft notes or an unfinished step. */
export function listUnfinishedReviews(store: GitLabPublishStore, prKey: string): GitLabPublishOperationRecord[] {
  return store.listPublishOperations(prKey).filter(unfinished);
}

function reviewerStateOf(decision: GitLabReviewPublishDecision): "requested_changes" | "reviewed" | undefined {
  if (decision === "request_changes") return "requested_changes";
  if (decision === "reviewed") return "reviewed";
  return undefined;
}

export async function submitReview(
  deps: GitLabPublishDeps,
  store: GitLabPublishStore,
  input: SubmitReviewInput,
): Promise<GitLabPublishResult> {
  const r = resolve(deps, input.prKey, input.callerProfileId);
  if (input.decision !== "none" && !input.expectedSha) throw new Error("The merge request head SHA is required.");
  if (
    (input.decision === "request_changes" || input.decision === "reviewed") &&
    r.connection.capabilities?.requestChanges !== "yes"
  ) {
    throw new Error("This GitLab connection does not support requesting changes (it needs a Premium plan).");
  }
  return queue.run(queueKey(r.connection.id, r.prKey), async () => {
    await reconcile(store, r.prKey, r.now());
    if (listUnfinishedReviews(store, r.prKey).some(hasPendingDraftNotes)) {
      throw new Error(
        "An earlier review of this merge request was not finished and still has draft notes on GitLab. Finish or discard it first.",
      );
    }
    const { mr, refs, versionBehind, webUrl, getPosition } = await readFresh(r);
    if (input.decision !== "none" && String(mr?.sha || "") !== input.expectedSha) {
      throw new Error("The merge request changed since you reviewed it (new commits). Refresh and try again.");
    }
    const record = newRecord("send-as-review", r.prKey, webUrl, r.now());
    record.decision = input.decision;
    record.expectedSha = input.expectedSha;
    if (input.note?.trim()) record.note = input.note.trim();
    activeOperations.add(record.operationId);
    try {
      await persist(store, record, r.now());
      // Step 1-2: reserve the queued drafts and create one draft note per item (ids journalled after each).
      await store.syncPendingDrafts(r.prKey, async (entry) => {
        const item = itemFromEntry(entry);
        record.items.push(item);
        const fail = async (state: GitLabPublishItemState, message: string, url?: string): Promise<never> => {
          item.state = state;
          item.message = message;
          if (url) item.url = url;
          await persist(store, record, r.now());
          throw new GitLabPublishItemError(state, message, url);
        };
        const earlier = await earlierSendProblem(r, store, item, webUrl);
        if (earlier) return fail("verify-on-gitlab", earlier.message, earlier.url);
        const checked = checkAnchor(item, entry, refs, versionBehind);
        if (checked && "state" in checked) return fail(checked.state, checked.message);
        const position = checked
          ? await getPosition(checked.anchor).catch((error: unknown) =>
              fail("failed", errorText(error, "Could not read the GitLab diff for this comment.")),
            )
          : undefined;
        item.sentAt = new Date(r.now()).toISOString();
        await persist(store, record, r.now());
        try {
          const created = await r.api.createDraftNote(r.connection, r.token, r.projectId, r.iid, {
            note: item.body,
            ...(checked && { position, commitId: checked.anchor.headSha }),
            ...(item.kind === "reply" ? { inReplyToDiscussionId: item.inReplyToDiscussionId } : {}),
          });
          const id = Number(created?.id);
          if (!Number.isSafeInteger(id) || id <= 0) throw new Error("GitLab did not return the draft note id.");
          item.draftNoteId = id;
        } catch (error) {
          if (isAmbiguousSendError(error)) {
            return fail(
              "verify-on-gitlab",
              `The answer from GitLab was lost (${errorText(error, "no answer")}). A pending draft note may exist on the merge request; check it there.`,
            );
          }
          return fail("failed", errorText(error, "GitLab refused the draft note."));
        }
        item.state = "draft-created";
        await persist(store, record, r.now());
        // The local draft is dropped by the store once this returns: the journal now holds the draft note id.
        return { publishedAt: new Date(r.now()).toISOString(), threadId: item.discussionId };
      });
      await runPublishSteps(r, store, record);
    } catch (error) {
      record.state = "needs-attention";
      record.error = errorText(error, "Sending the review failed.");
      await persist(store, record, r.now());
      throw error;
    } finally {
      activeOperations.delete(record.operationId);
    }
    return resultOf(record);
  });
}

/** Steps 3-5 on an operation whose draft notes exist: verify, bulk_publish, approve. Resumable at any point. */
async function runPublishSteps(
  r: Resolved,
  store: GitLabPublishStore,
  record: GitLabPublishOperationRecord,
  /**
   * Finish is the user's explicit choice to go on without the items that never became draft notes (they stay local
   * drafts and keep their failed state); a fresh send refuses to publish a partial review.
   */
  opts: { skipBlocked?: boolean } = {},
): Promise<void> {
  const created = record.items.filter((item) => item.state === "draft-created");
  const blocked =
    !opts.skipBlocked && record.items.some((item) => item.state !== "draft-created" && item.state !== "published");
  const reviewerState = reviewerStateOf(record.decision || "none");

  if (record.bulk?.state !== "published") {
    if (blocked) {
      // Some items were not turned into draft notes: nothing is published on top of that. The created ones
      // stay pending on GitLab and are offered for finish / discard.
      record.state = "needs-attention";
      record.bulk = {
        state: "skipped",
        message:
          "Not published: some comments could not be turned into draft notes. Finish publishes the others without them; discard restores all comments as local drafts.",
      };
      await persist(store, record, r.now());
      return;
    }
    const pending = (await r.api.listDraftNotes(r.connection, r.token, r.projectId, r.iid)).items as Array<{
      id: number;
    }>;
    const pendingIds = new Set(pending.map((draft) => Number(draft.id)));
    const missing = created.filter((item) => !pendingIds.has(item.draftNoteId as number));
    if (missing.length) {
      record.state = "needs-attention";
      record.bulk = {
        state: "failed",
        message: `${missing.length} of the draft notes created for this review no longer exist on GitLab (deleted there?). Nothing was published.`,
      };
      await persist(store, record, r.now());
      return;
    }
    // `bulk_publish` publishes EVERY pending draft note of the user unless it is told `ids`. Drafts the user made
    // in the GitLab web UI are not ours and must stay untouched, so a foreign pending draft blocks the call when
    // it would not be limited to our ids: always without created drafts (nothing to name), and with created
    // drafts unless the server is known to honour `ids` (19.7+; unverified, so older / unknown servers refuse).
    const ownIds = new Set(created.map((item) => item.draftNoteId as number));
    const foreign = pending.filter((draft) => !ownIds.has(Number(draft.id)));
    const wouldPublish = created.length > 0 || Boolean(reviewerState) || Boolean(record.note);
    if (wouldPublish && foreign.length) {
      const idsHonoured = created.length > 0 && gitlabVersionFeatures(r.connection.server?.version).bulkPublishIds;
      if (!idsHonoured) {
        record.state = "needs-attention";
        record.bulk = {
          state: "failed",
          message: created.length
            ? "You have pending draft comments on this merge request in GitLab that this GitLab version might publish together with the review. Publish or delete them there first; they were not touched, and this review's draft notes stay pending (finish or discard it afterwards)."
            : "You have pending draft comments on this merge request in GitLab. Publish or delete them there first; they were not touched.",
        };
        await persist(store, record, r.now());
        return;
      }
    }
    if (created.length || reviewerState || record.note) {
      try {
        await r.api.bulkPublishDraftNotes(r.connection, r.token, r.projectId, r.iid, {
          ...(created.length ? { ids: created.map((item) => item.draftNoteId as number) } : {}),
          ...(record.note ? { note: record.note } : {}),
          ...(reviewerState ? { reviewerState } : {}),
        });
      } catch (error) {
        record.state = "needs-attention";
        record.bulk = isAmbiguousSendError(error)
          ? {
              state: "verify-on-gitlab",
              message: `The answer from GitLab was lost (${errorText(error, "no answer")}). The review may already be published; check the merge request.`,
            }
          : { state: "failed", message: errorText(error, "GitLab refused to publish the review.") };
        await persist(store, record, r.now());
        return;
      }
      for (const item of created) item.state = "published";
      record.bulk = { state: "published" };
      await persist(store, record, r.now()); // journalled before approve: a retry never repeats the publication
    } else {
      record.bulk = { state: "skipped" };
    }
  }

  // Step 5: approve is a separate step with its own result.
  if (record.decision === "approve" && record.approve?.state !== "done") {
    try {
      await r.api.approveMergeRequest(r.connection, r.token, r.projectId, r.iid, { sha: record.expectedSha });
      record.approve = { state: "done" };
    } catch (error) {
      const text =
        isGitLabRequestError(error) && error.status === 409
          ? "The merge request changed since you reviewed it (new commits); the comments are published but the approval was not recorded. Refresh and approve the current version."
          : isGitLabRequestError(error) && error.kind === "auth"
            ? "GitLab answered 401 to the approval: the token may be invalid or expired, or GitLab does not allow you to approve this merge request (for example you are its author or have already approved). The comments are published."
            : isGitLabRequestError(error) && error.kind === "forbidden"
              ? "GitLab refused the approval (the token or your role is not allowed to approve this merge request). The comments are published."
              : `The comments are published but the approval failed: ${errorText(error, "GitLab refused it.")}`;
      record.approve = { state: "failed", message: text };
      record.state = "needs-attention";
      await persist(store, record, r.now());
      return;
    }
  }
  record.state = "done";
  await persist(store, record, r.now());
}

// ---------------------------------------------------------------------------
// Recovery: finish or discard, always the user's choice
// ---------------------------------------------------------------------------

function loadUnfinished(store: GitLabPublishStore, prKey: string, operationId: string): GitLabPublishOperationRecord {
  const op = store.getPublishOperation(operationId);
  if (!op || op.prKey !== prKey || !unfinished(op)) throw new Error("There is no unfinished review with that id.");
  return op;
}

/** Continue an interrupted review from its journalled step (same decision and expected SHA as when it started). */
export async function finishReview(
  deps: GitLabPublishDeps,
  store: GitLabPublishStore,
  input: { prKey: string; operationId: string; callerProfileId?: string },
): Promise<GitLabPublishResult> {
  const r = resolve(deps, input.prKey, input.callerProfileId);
  return queue.run(queueKey(r.connection.id, r.prKey), async () => {
    await reconcile(store, r.prKey, r.now());
    const record = loadUnfinished(store, r.prKey, input.operationId);
    activeOperations.add(record.operationId);
    try {
      if (record.bulk?.state === "verify-on-gitlab") {
        // The answer was lost: if every draft note of ours is still pending, the review was NOT published and
        // retrying is safe. If any is gone it probably was; that is for the person to confirm, never assumed.
        const pending = new Set(
          (await r.api.listDraftNotes(r.connection, r.token, r.projectId, r.iid)).items.map((d: { id: number }) =>
            Number(d.id),
          ),
        );
        const created = record.items.filter((item) => item.state === "draft-created");
        if (created.some((item) => !pending.has(item.draftNoteId as number))) {
          throw new Error(
            "Some of this review's draft notes are no longer pending on GitLab, so the review was probably published. Check the merge request, then discard this record.",
          );
        }
      }
      record.state = "running";
      delete record.error;
      await persist(store, record, r.now());
      await runPublishSteps(r, store, record, { skipBlocked: true });
    } catch (error) {
      record.state = "needs-attention";
      await persist(store, record, r.now());
      throw error;
    } finally {
      activeOperations.delete(record.operationId);
    }
    return resultOf(record);
  });
}

async function restoreLocalDraft(store: GitLabPublishStore, prKey: string, item: GitLabPublishItem): Promise<void> {
  if (!store.createDraftComment) throw new Error("the review bridge store cannot restore drafts");
  await store.createDraftComment({
    prKey,
    body: item.body,
    ...(item.inReplyToDiscussionId ? { threadId: item.inReplyToDiscussionId } : {}),
    ...(item.restore?.filePath ? { filePath: item.restore.filePath } : {}),
    ...(item.restore?.lineNumber ? { lineNumber: item.restore.lineNumber } : {}),
    ...(item.restore?.lineSide ? { lineSide: item.restore.lineSide } : {}),
    ...(item.restore?.anchor ? { anchor: item.restore.anchor } : {}),
    autoQueue: false,
  });
}

/**
 * Restore the comments of this operation's draft notes as local drafts, delete those draft notes from GitLab (only
 * ours) and close the record. A draft note that is already gone is fine.
 */
export async function discardReview(
  deps: GitLabPublishDeps,
  store: GitLabPublishStore,
  input: { prKey: string; operationId: string; callerProfileId?: string },
): Promise<GitLabPublishResult> {
  const r = resolve(deps, input.prKey, input.callerProfileId);
  return queue.run(queueKey(r.connection.id, r.prKey), async () => {
    const record = loadUnfinished(store, r.prKey, input.operationId);
    const failures: string[] = [];
    for (const item of record.items) {
      if (item.state !== "draft-created" || !item.draftNoteId) continue;
      // The store dropped the local draft when its draft note was created, so the text would survive only in the
      // journal. Put it back (not queued: the user decides again) BEFORE the draft note is deleted from GitLab.
      if (!item.restored) {
        try {
          await restoreLocalDraft(store, r.prKey, item);
          item.restored = true;
          await persist(store, record, r.now());
        } catch (error) {
          failures.push(`could not restore a comment as a local draft: ${errorText(error, "unknown error")}`);
          continue;
        }
      }
      try {
        await r.api.deleteDraftNote(r.connection, r.token, r.projectId, r.iid, item.draftNoteId);
        item.state = "failed";
        item.message = "Discarded: the draft note was deleted from GitLab.";
        delete item.draftNoteId;
      } catch (error) {
        if (isGitLabRequestError(error) && error.status === 404) {
          item.state = "failed";
          item.message = "Discarded: the draft note was already gone.";
          delete item.draftNoteId;
        } else {
          failures.push(errorText(error, "delete failed"));
        }
      }
      await persist(store, record, r.now());
    }
    if (failures.length) {
      throw new Error(`${failures.length} draft note(s) could not be deleted from GitLab: ${failures[0]}`);
    }
    record.state = "done";
    record.error = "Discarded by the user.";
    await persist(store, record, r.now());
    return resultOf(record);
  });
}

/** One entry point for the manager's thin `publishReviewDrafts` method. */
export type PublishReviewDraftsInput =
  | { action: "queued"; prKey: string; callerProfileId?: string }
  | ({ action: "submit" } & SubmitReviewInput)
  | { action: "finish" | "discard"; prKey: string; operationId: string; callerProfileId?: string };

export function publishReviewDrafts(
  deps: GitLabPublishDeps,
  store: GitLabPublishStore | null | undefined,
  input: PublishReviewDraftsInput,
): Promise<GitLabPublishResult> {
  if (!store?.savePublishOperation) return Promise.reject(new Error("The review bridge store is not available."));
  switch (input.action) {
    case "queued":
      return publishQueuedDrafts(deps, store, input);
    case "submit":
      return submitReview(deps, store, input);
    case "finish":
      return finishReview(deps, store, input);
    case "discard":
      return discardReview(deps, store, input);
    default:
      return Promise.reject(new Error("Unknown publish action."));
  }
}
