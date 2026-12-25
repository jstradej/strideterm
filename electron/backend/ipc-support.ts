// What ipc.ts and more than one of its modules need.
import type { createRuntime } from "./runtime.js";
import { errorMessage } from "../shared/error-message.js";

export type Runtime = Awaited<ReturnType<typeof createRuntime>>;

export type FolderGrant = { scope: string; version: number; root: string };

/** A rejection's message for the log. */
export function describeIpcFailure(err: unknown): string {
  return errorMessage(err, "IPC request failed");
}
