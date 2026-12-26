import { describe, expect, test } from "vitest";
import { startsFreshSession } from "./worktree-agent.js";
import { agentResumeCommand } from "./agent-conversations.js";
import { agentCommandWithModel } from "./jira-development.js";

const ID = "11111111-2222-3333-4444-555555555555";

describe("startsFreshSession", () => {
  test.each([
    ["claude", "claude"],
    ["claude", "claude --model opus --effort=high --dangerously-skip-permissions"],
    ["claude", 'claude --disallowedTools "Bash(git push *)" WebFetch --restricted --add-dir ../lib'],
    ["claude", "claude --disallowed-tools=Bash --mcp-config a.json b.json --strict-mcp-config"],
    ["codex", "codex --add-dir ../lib --disable apps --no-alt-screen"],
    ["codex", 'codex -c model_reasoning_effort="high" -s workspace-write -p work'],
    ["copilot", "copilot --allow-all-tools --model x"],
    ["opencode", "opencode -m provider/model"],
  ] as const)("reuses a %s tab: %s", (agent, command) => {
    expect(startsFreshSession(command, agent)).toBe(true);
  });

  test.each(["claude", "codex", "copilot", "opencode"] as const)(
    "reuses a tab holding the app's own %s command with a model and an effort",
    (agent) => {
      for (const choice of [{}, { model: "m" }, { model: "m", effort: "high" }]) {
        const command = agentCommandWithModel(agent, agent, choice)!;
        expect(startsFreshSession(command, agent), command).toBe(true);
      }
    },
  );

  test.each([
    ["claude", agentResumeCommand({ provider: "claude", sessionId: ID })],
    ["codex", agentResumeCommand({ provider: "codex", sessionId: ID })],
    ["claude", "claude -r"],
    ["claude", `claude -r ${ID}`],
    ["claude", `claude --resume=${ID}`],
    ["claude", "claude -c"],
    ["claude", "claude --continue"],
    ["claude", "claude --continue=true"],
    ["claude", `claude --model opus --fork-session --resume ${ID}`],
    ["claude", "claude -p"],
    ["claude", "claude --print"],
    ["claude", `claude --session-id ${ID}`],
    ["claude", 'claude "do something"'],
    ["claude", "claude --model --continue"],
    ["claude", "claude --some-new-flag"],
    ["claude", `claude --disallowedTools Bash --resume ${ID}`],
    ["codex", "codex -C /elsewhere"],
    ["codex", "codex resume --last"],
    ["codex", `codex fork ${ID}`],
    ["codex", "codex exec"],
    ["codex", "codex e"],
    ["codex", "codex review"],
    ["codex", "codex --model x resume"],
    ["copilot", "copilot -r"],
    ["copilot", `copilot --resume=${ID}`],
    ["copilot", "copilot --continue"],
    ["copilot", "copilot -p hello"],
    ["copilot", "copilot -i hello"],
    ["opencode", "opencode -c"],
    ["opencode", "opencode --continue"],
    ["opencode", `opencode -s ${ID}`],
    ["opencode", `opencode --session=${ID}`],
    ["opencode", "opencode --fork"],
    ["opencode", "opencode run hello"],
    ["opencode", "opencode attach http://localhost:1"],
    ["claude", "codex"],
  ] as const)("does not reuse for %s: %s", (agent, command) => {
    expect(startsFreshSession(command, agent)).toBe(false);
  });
});
