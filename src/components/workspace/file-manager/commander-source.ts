export interface CommanderSshTarget {
  workspaceId: string;
  panelId: string;
  label: string;
}

export type CommanderSourceKind = "workspace" | "drive" | "ssh";

export const COMMANDER_REMOTE_DRAG = "application/x-strideterm-commander";
