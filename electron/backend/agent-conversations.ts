import { randomUUID } from "node:crypto";
import { readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseAgentCommand } from "../shared/agent-ssh.js";
import { isAgentSessionId, type AgentConversation } from "../shared/agent-conversations.js";
import type { PanelState, WorkspaceState } from "../shared/types/state.js";
import { getLogger } from "./logger.js";

const log = getLogger("agent-conversations");
type Entry = Omit<AgentConversation, "liveViewId"> & { profileId: string; root: string };
const limit = 100;

function parseEntry(value: unknown): Entry | null {
  if (!value || typeof value !== "object") return null;
  const { profileId, workspaceId, provider, sessionId, root, cwd, updatedAt } = value as Entry;
  if (
    !isAgentSessionId(sessionId) ||
    !["claude", "codex", "gemini"].includes(provider) ||
    ![workspaceId, profileId, root, cwd, updatedAt].every(
      (s) => typeof s === "string" && s.length > 0 && s.length <= 4096,
    ) ||
    !path.isAbsolute(cwd) ||
    !Number.isFinite(Date.parse(updatedAt))
  )
    return null;
  return { profileId, workspaceId, provider, sessionId, root, cwd, updatedAt };
}

function localProvider(panel: PanelState) {
  if (panel.launch || panel.hostedBy) return null;
  return parseAgentCommand(panel.command)?.provider;
}

export async function createConversationHistory(userDataPath: string) {
  const file = path.join(userDataPath, "agent-conversations.json");
  let entries: Entry[] = [];
  try {
    const saved: unknown = JSON.parse(await readFile(file, "utf8"));
    if (Array.isArray(saved))
      entries = saved
        .slice(0, limit)
        .map(parseEntry)
        .filter((entry): entry is Entry => !!entry);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      log.warn("Cannot read agent conversation history", { error });
  }
  let pending = Promise.resolve();
  let saveError = false;
  function persist() {
    pending = pending.then(async () => {
      const tmp = file + "." + randomUUID();
      try {
        await writeFile(tmp, JSON.stringify(entries), { mode: 0o600, flag: "wx" });
        await rename(tmp, file);
        saveError = false;
      } catch (error) {
        saveError = true;
        log.error("Cannot save agent conversation history", { error });
        await rm(tmp, { force: true }).catch(() => undefined);
      }
    });
  }
  return {
    flush: () => pending,
    record(ws: WorkspaceState, panel: PanelState, nativeId: unknown) {
      if (ws.kind !== "terminal" || ws.task || ws.automation || !isAgentSessionId(nativeId)) return;
      const provider = localProvider(panel);
      if (provider !== "claude" && provider !== "codex" && provider !== "gemini") return;
      const item = parseEntry({
        profileId: ws.profileId || "default",
        workspaceId: ws.id,
        provider,
        sessionId: nativeId,
        root: ws.cwd,
        cwd: panel.cwd || ws.cwd,
        updatedAt: new Date().toISOString(),
      });
      if (!item) return;
      entries = [
        item,
        ...entries.filter(
          (e) => e.profileId !== item.profileId || e.provider !== item.provider || e.sessionId !== item.sessionId,
        ),
      ].slice(0, limit);
      persist();
    },
    async list(
      profile: string,
      workspaces: WorkspaceState[],
      activeId: (viewId: string) => string | undefined,
    ): Promise<AgentConversation[]> {
      if (saveError) throw new Error("Could not save recent conversations. Check the application data directory.");
      const visible = new Map(
        workspaces
          .filter(
            (ws) => ws.kind === "terminal" && !ws.task && !ws.automation && (ws.profileId || "default") === profile,
          )
          .map((ws) => [ws.id, ws]),
      );
      const results: AgentConversation[] = [];
      const dirs = new Map<string, Promise<boolean>>();
      for (const entry of entries) {
        const { workspaceId, sessionId, provider, cwd, updatedAt } = entry;
        const ws = visible.get(workspaceId);
        if (!ws || entry.profileId !== profile || entry.root !== ws.cwd) continue;
        const live = ws.panels.find(
          (panel) => localProvider(panel) === provider && activeId(ws.id + ":" + panel.id) === sessionId,
        );
        if (!dirs.has(cwd))
          dirs.set(
            cwd,
            stat(cwd).then(
              (info) => info.isDirectory(),
              () => false,
            ),
          );
        results.push({
          workspaceId,
          sessionId,
          provider,
          cwd,
          updatedAt,
          ...(live ? { liveViewId: ws.id + ":" + live.id } : {}),
        });
      }
      const existing = new Set<string>();
      await Promise.all(
        [...dirs].map(async ([dir, check]) => {
          if (await check) existing.add(dir);
        }),
      );
      return results.filter((item) => existing.has(item.cwd));
    },
  };
}
