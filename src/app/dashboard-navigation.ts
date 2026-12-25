interface WindowSelection {
  workspaceId: string;
  profileId: string | null;
}

/**
 * Whether a change of this window's active workspace was a visit somewhere else. A profile switch, the first
 * selection after startup and the replacement of a deleted workspace are not.
 */
export function leavesDashboard(
  previous: WindowSelection,
  next: WindowSelection,
  workspaces: { id: string }[],
): boolean {
  if (next.profileId !== previous.profileId || next.workspaceId === previous.workspaceId) return false;
  return !!next.workspaceId && workspaces.some((workspace) => workspace.id === previous.workspaceId);
}
