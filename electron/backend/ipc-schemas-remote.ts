import { z } from "zod";
import { nonEmptyString, terminalResizeSchema } from "./ipc-schemas-primitives.js";

export const wsTerminalInputSchema = z.object({
  type: z.literal("terminal:input"),
  replyToSeq: z.number().int().positive().optional(),
  sessionId: nonEmptyString,
  data: z.string(),
  /**
   * Workspace whose UI the viewer typed in. Only ever a HINT — the runtime
   * validates it against the session before crediting the workspace with
   * work, so a crafted value can at worst be ignored. Needed because an
   * attached task's Primary tab is presented in the task workspace while its
   * session id still names the source workspace.
   */
  originWorkspaceId: z.string().optional(),
  /**
   * Present when `data` is a click the viewer synthesised (a tap): the pointer
   * motion to deliver first, empty when the app does not track motion. The
   * runtime sequences focus, arrival and click at the PTY.
   */
  pointerArrival: z.string().max(256).optional(),
});
export type WsTerminalInput = z.infer<typeof wsTerminalInputSchema>;

export const wsTerminalSubmitSchema = z.object({
  type: z.literal("terminal:submit"),
  sessionId: nonEmptyString,
  text: z.string(),
  originWorkspaceId: z.string().optional(),
});
export type WsTerminalSubmit = z.infer<typeof wsTerminalSubmitSchema>;

export const wsTerminalResizeSchema = terminalResizeSchema.extend({
  type: z.literal("terminal:resize"),
  sessionId: nonEmptyString,
});
export type WsTerminalResize = z.infer<typeof wsTerminalResizeSchema>;

// The complete set of terminal sessions a remote client currently renders.
// Resending the same set is idempotent; an empty set means "render nothing".
// Bounded generously here; the server applies its own runtime cap as well.
export const wsTerminalSubscribeSchema = z.object({
  type: z.literal("terminal:subscribe"),
  sessionIds: z.array(nonEmptyString).max(256),
  // Ids of `sessionIds` to replay again even though this socket already streams
  // them — the client lost its proof of having rendered them. Ignored for an id
  // the same message does not subscribe.
  replay: z.array(nonEmptyString).max(256).optional(),
  // Present (even empty) when the client can append a delta replay: what it already shows, per id.
  // A malformed value only loses the savings, never the subscription.
  have: z
    .array(
      z.object({
        sessionId: nonEmptyString,
        epoch: z.string().min(1).max(64),
        seq: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
      }),
    )
    .max(256)
    .optional()
    .catch([]),
});
export type WsTerminalSubscribe = z.infer<typeof wsTerminalSubscribeSchema>;

// Page-side timing of one connection's first parsed replay. Durations and sizes only.
const timingMs = z.number().int().min(0).max(86_400_000);
export const wsClientTerminalTimingSchema = z.object({
  type: z.literal("client:terminal-timing"),
  reconnect: z.boolean(),
  delta: z.boolean(),
  chars: z.number().int().min(0).max(10_000_000),
  pageMs: timingMs,
  openMs: timingMs,
  subscribeMs: timingMs.optional(),
  replayMs: timingMs,
  parsedMs: timingMs,
});

// The complete set of slim-core DETAIL resources a remote client currently
// renders (git panes, docker pane, provider inbox/review panes across every
// visible grid cell). Analogous to terminal:subscribe: the client sends the
// whole set, the server pushes resource:invalidate for changed/new ones.
export const wsResourceInterestSchema = z.object({
  type: z.literal("resource:interest"),
  resources: z.array(nonEmptyString).max(256),
});
export type WsResourceInterest = z.infer<typeof wsResourceInterestSchema>;

// Per-pane Git checkout interest. Unlike resource:interest (which identifies
// only a workspace for remote detail invalidation), this carries the selected
// repository root and is owned by the server socket that sent it.
export const wsGitInterestSchema = z.object({
  type: z.literal("git:interest"),
  viewId: nonEmptyString.max(200),
  workspaceId: nonEmptyString.max(512),
  rootPath: z.string().max(4096).default(""),
  scope: z.enum(["summary", "detail"]).default("detail"),
  active: z.boolean(),
  generation: z.number().int().nonnegative(),
});
export type WsGitInterest = z.infer<typeof wsGitInterestSchema>;

// Client → server over the WS socket: keystrokes/resizes for a docker exec
// shell session. Mirrors wsTerminalInputSchema/wsTerminalResizeSchema above —
// a docker shell is a PTY-like stream just like a regular terminal, and
// write/resize are per-keystroke frequent, so they ride the socket instead of
// an HTTP POST per keystroke. `data`/cols/rows caps match the existing IPC-side
// dockerShellWriteSchema/dockerShellResizeSchema above.
export const wsDockerShellWriteSchema = z.object({
  type: z.literal("docker:shell:write"),
  sessionId: nonEmptyString,
  data: z.string().max(1024 * 1024),
});
export type WsDockerShellWrite = z.infer<typeof wsDockerShellWriteSchema>;

export const wsDockerShellResizeSchema = z.object({
  type: z.literal("docker:shell:resize"),
  sessionId: nonEmptyString,
  cols: z.number().int().positive().max(1000),
  rows: z.number().int().positive().max(1000),
});
export type WsDockerShellResize = z.infer<typeof wsDockerShellResizeSchema>;

export const remoteClientTargetActivateSchema = z
  .object({
    profileId: z.string().min(1),
    workspaceId: z.string().min(1),
  })
  .strict();
export type RemoteClientTargetActivate = z.infer<typeof remoteClientTargetActivateSchema>;
