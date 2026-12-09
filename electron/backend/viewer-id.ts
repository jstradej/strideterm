/**
 * Viewer identifiers.
 *
 * A "viewer" is a concrete view onto the runtime: a desktop window
 * (WindowSlot, identified by its slot id) or a remote/mobile browser client
 * (RemoteClientContext, identified by `remote:<sessionId>`). Runtime methods
 * that accept a `windowId` accept either form — desktop ids resolve through
 * windowSlots, remote ids through the RemoteClientRegistry. This lets every
 * profile-scoped guard and per-viewer mutation work for remote clients whose
 * profile is not open in any desktop window.
 */

export const REMOTE_VIEWER_PREFIX = "remote:";

/** Build the viewer id for a remote client session. */
export function remoteViewerId(sessionId: string): string {
  return `${REMOTE_VIEWER_PREFIX}${sessionId}`;
}

/** Returns the remote session id when `viewerId` is a remote viewer id, else null. */
export function parseRemoteViewerId(viewerId: string | undefined | null): string | null {
  if (!viewerId || !viewerId.startsWith(REMOTE_VIEWER_PREFIX)) return null;
  const sessionId = viewerId.slice(REMOTE_VIEWER_PREFIX.length);
  return sessionId || null;
}

/**
 * The viewer an agent's internal MCP tool calls act as: a desktop-class caller bound to the profile of the agent
 * tab (the session) the grant was minted for. It is never a remote viewer, so the desktop-only handlers accept it,
 * and it resolves to nothing once that session is gone.
 */
export const AGENT_VIEWER_PREFIX = "agent:";

export function agentViewerId(sessionId: string): string {
  return `${AGENT_VIEWER_PREFIX}${sessionId}`;
}

/** Returns the session id when `viewerId` is an agent viewer id, else null. */
export function parseAgentViewerId(viewerId: string | undefined | null): string | null {
  if (!viewerId || !viewerId.startsWith(AGENT_VIEWER_PREFIX)) return null;
  return viewerId.slice(AGENT_VIEWER_PREFIX.length) || null;
}

/**
 * The viewer a background operation started by an agent acts as. It is pinned to the profile the agent's grant was
 * minted in, so the work does not depend on the agent's tab staying open: `agent:<sessionId>` resolves to nothing
 * once that session stops, and the operation would then fall back to the default profile. Like an agent viewer it is
 * desktop-class and never a remote viewer; the backend alone builds it, from a grant.
 */
export const AGENT_PROFILE_VIEWER_PREFIX = "agent-profile:";

export function agentProfileViewerId(profileId: string): string {
  return `${AGENT_PROFILE_VIEWER_PREFIX}${profileId}`;
}

/** Returns the profile id when `viewerId` is a pinned agent operation viewer id, else null. */
export function parseAgentProfileViewerId(viewerId: string | undefined | null): string | null {
  if (!viewerId || !viewerId.startsWith(AGENT_PROFILE_VIEWER_PREFIX)) return null;
  return viewerId.slice(AGENT_PROFILE_VIEWER_PREFIX.length) || null;
}
