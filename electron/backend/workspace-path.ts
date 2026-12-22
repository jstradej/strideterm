import os from "node:os";
import path from "node:path";

/** Expand the current user's home on the workspace host, including for mobile clients. */
export function expandWorkspaceHome(value: string, home?: string, paths = path): string {
  if (typeof value !== "string" || value[0] !== "~") return value;
  if (value === "~") return home ?? os.homedir();
  if (value[1] !== "/" && value[1] !== paths.sep) return value;
  // Join so that a second slash in ~//project cannot discard the home directory.
  return paths.join(home ?? os.homedir(), value.slice(2), ".");
}
