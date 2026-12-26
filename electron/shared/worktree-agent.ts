import { z } from "zod";
import {
  EFFORT_LEVELS,
  MODEL_ID_MAX_LENGTH,
  MODEL_ID_RULE,
  PROVIDER_CHOICES,
  isValidModelId,
} from "./agent-provider-catalog.js";
import { parseAgentCommand } from "./agent-ssh.js";
import { developmentAgentSchema, type JiraDevelopmentAgent } from "./jira-development.js";
import { isProviderInboxKind } from "./review-providers.js";

/** The agent start that follows New worktree: the worktree is answered first, the agent reports here. */
export const OPERATION_KIND_WORKTREE_AGENT = "worktree.agent-start";

/** The `agent` field of create-worktree: one interactive agent, optionally with its first message. */
export const worktreeAgentSchema = z
  .object({
    agent: developmentAgentSchema,
    model: z.string().trim().min(1).max(MODEL_ID_MAX_LENGTH).refine(isValidModelId, MODEL_ID_RULE).optional(),
    effort: z.enum(EFFORT_LEVELS).optional(),
    prompt: z.string().trim().max(32_000).optional(),
  })
  .strict()
  .refine(
    ({ agent, effort }) =>
      !effort || Boolean(PROVIDER_CHOICES.find(({ id }) => id === agent)?.effortLevels.includes(effort)),
    { path: ["effort"], message: "This agent does not offer that effort level." },
  );
export type WorktreeAgentInput = z.infer<typeof worktreeAgentSchema>;

/** Kinds whose copy shows ordinary terminal tabs; inboxes, boards, Docker, groups and task runners do not. */
export function worktreeAgentSupported(kind: unknown): boolean {
  return (
    !["docker", "task", "automation", "group", "jira", "jira-board"].includes(String(kind)) &&
    !isProviderInboxKind(kind)
  );
}

/**
 * Options that keep a launch a fresh interactive session: the ones taking a value, the ones taking several, and the
 * plain switches. The restricting ones matter most: a tab left out here loses its limits to the plain template.
 */
const FRESH_OPTIONS: Record<JiraDevelopmentAgent, { valued: string[]; variadic?: string[]; plain: string[] }> = {
  claude: {
    valued: [
      ...["--model", "--fallback-model", "--effort", "--permission-mode", "--settings", "--setting-sources"],
      ...["--agent", "--agents", "--system-prompt", "--append-system-prompt", "--plugin-dir"],
    ],
    variadic: [
      ...["--allowedTools", "--allowed-tools", "--disallowedTools", "--disallowed-tools", "--tools"],
      ...["--add-dir", "--mcp-config"],
    ],
    plain: [
      ...["--dangerously-skip-permissions", "--allow-dangerously-skip-permissions", "--verbose", "--ide"],
      ...["--chrome", "--no-chrome", "--restricted", "--safe-mode", "--bare", "--strict-mcp-config"],
    ],
  },
  codex: {
    valued: [
      ...["--model", "-m", "--config", "-c", "--profile", "-p", "--sandbox", "-s", "--ask-for-approval", "-a"],
      ...["--add-dir", "--enable", "--disable", "--local-provider"],
    ],
    plain: [
      ...["--full-auto", "--dangerously-bypass-approvals-and-sandbox", "--yolo", "--search", "--no-daemon"],
      ...["--approve-for-me", "--strict-config", "--oss", "--no-alt-screen"],
    ],
  },
  copilot: {
    valued: ["--model", "--reasoning-effort"],
    plain: ["--allow-all", "--allow-all-tools", "--allow-all-paths", "--allow-all-urls", "--yolo", "--banner"],
  },
  opencode: { valued: ["--model", "-m", "--agent", "--log-level"], plain: ["--print-logs"] },
};

/**
 * Whether a tab's command may get a new task: it starts a new interactive session of `agent`. An allowlist, so a
 * resume, continue, fork, one-shot or subcommand form, and anything unknown, is refused. A tab made by "Resume
 * conversation" would otherwise take the task into that old conversation.
 */
export function startsFreshSession(command: unknown, agent: JiraDevelopmentAgent): boolean {
  const parsed = parseAgentCommand(command);
  if (parsed?.provider !== agent) return false;
  const { valued, variadic = [], plain } = FRESH_OPTIONS[agent];
  for (let index = 0; index < parsed.args.length; index += 1) {
    const arg = parsed.args[index]!;
    const flag = arg.split("=", 1)[0]!;
    if (valued.includes(flag) || variadic.includes(flag)) {
      if (flag === arg && (parsed.args[++index] ?? "-").startsWith("-")) return false;
      if (variadic.includes(flag)) while (/^[^-]/u.test(parsed.args[index + 1] ?? "")) index += 1;
    } else if (!plain.includes(arg)) return false;
  }
  return true;
}
