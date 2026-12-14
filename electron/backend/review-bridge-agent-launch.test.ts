import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  buildAgentMcpLaunch,
  buildAgentSshMcpServerSpec,
  buildInternalMcpServerSpec,
  buildReviewAgentLaunch as _buildReviewAgentLaunch,
  detectReviewAgentPanel,
  sandboxBridgeEntry,
} from "./review-bridge-agent-launch.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const buildReviewAgentLaunch = _buildReviewAgentLaunch as (...args: any[]) => any;

function createContext() {
  return {
    prKey: "ado-main:repo-1:123",
    rootPath: "C:/Users/strad/.strideterm/review-bridge",
    checkoutPath: "C:/reviews/pr-123",
    expectedHead: "0123456789abcdef0123456789abcdef01234567",
    baseCommit: "abcdef0123456789abcdef0123456789abcdef01",
    repository: {
      id: "repo-1",
      name: "orders",
    },
    pullRequest: {
      id: 123,
      title: "Review bridge",
      sourceRefName: "refs/heads/feature/review-bridge",
      targetRefName: "refs/heads/main",
    },
  };
}

function createWorkspace() {
  return {
    id: "workspace-review",
    cwd: "C:/reviews/pr-123",
    review: {
      provider: "azure-devops",
      prKey: "ado-main:repo-1:123",
    },
  };
}

describe("review bridge agent launch", () => {
  test("the standing review prompt names every registered review provider", () => {
    const launch = buildReviewAgentLaunch({
      workspace: createWorkspace(),
      panel: { id: "reviewer", title: "Reviewer", command: "claude --model sonnet" },
      context: createContext(),
      processInfo: { platform: "linux", execPath: "/usr/bin/node" },
    })!;
    expect(launch.args.join(" ")).toContain("pull request provider (Azure DevOps / GitHub / GitLab / Gitea) directly");
  });

  test.each([
    ["claude", "claude --model sonnet"],
    ["codex", "codex --model o3"],
    ["copilot", "copilot --model gpt-4.1"],
    ["opencode", "opencode --model anthropic/claude-sonnet-4"],
  ])("passes the one-shot draft-only review prompt to %s", (provider, command) => {
    const prompt = "Review this PR once; save local draft findings only.";
    const launch = buildReviewAgentLaunch({
      workspace: createWorkspace(),
      panel: { id: "reviewer", title: "Reviewer", command },
      context: createContext(),
      processInfo: { platform: "linux", execPath: "/usr/bin/node" },
      initialPrompt: prompt,
      draftOnlyReview: true,
    })!;
    expect(launch.args.join(" ")).toContain(prompt);
    expect(`${launch.args.join(" ")} ${JSON.stringify(launch.env || {})}`).toContain("--review-draft-only");
    expect(launch.args).not.toContain("--add-dir");
    if (provider === "claude") {
      expect(launch.args).toContain("--permission-mode");
      expect(launch.args).toContain("mcp__review__create_review_comment");
      expect(launch.args).not.toContain("Bash");
      expect(launch.args).toContain("-p");
    } else if (provider === "codex") {
      expect(launch.args).toContain("read-only");
      expect(launch.args).not.toContain("--ask-for-approval");
      expect(launch.args).toContain("exec");
      expect(launch.args.indexOf("exec")).toBeLessThan(
        launch.args.findIndex((arg: string) => arg.startsWith("mcp_servers.review.command=")),
      );
      expect(launch.args.at(-1)).toBe(prompt);
    } else if (provider === "copilot") {
      expect(launch.args).toContain("review(create_review_comment)");
      expect(launch.args).not.toContain("--allow-all-tools");
      expect(launch.args).toContain("--no-custom-instructions");
      expect(launch.args).toContain("-p");
      expect(launch.args).not.toContain("-i");
      expect(launch.env?.COPILOT_ALLOW_ALL).toBe("false");
    } else {
      expect(launch.args).not.toContain("--yolo");
      expect(launch.args).toContain("run");
      expect(launch.args).not.toContain("--prompt");
      expect(launch.args.at(-1)).toBe(prompt);
      const config = JSON.parse(launch.env?.OPENCODE_CONFIG_CONTENT || "{}");
      expect(config.permission.bash).toBe("deny");
      expect(config.permission.review_get_review_changes).toBe("allow");
    }
    expect(detectReviewAgentPanel({ title: "Reviewer", command })).toBe(provider);
  });

  test("adds the project skills plugin for Claude only, and only when given", () => {
    const base = {
      workspace: createWorkspace(),
      context: createContext(),
      processInfo: { platform: "linux", execPath: "/usr/bin/node" },
      initialPrompt: "Review prompt",
      draftOnlyReview: true,
      interactiveReview: true,
    };
    const claude = { panel: { id: "r", title: "Reviewer", command: "claude" } };
    const without = buildReviewAgentLaunch({ ...base, ...claude })!;
    expect(without.args).not.toContain("--plugin-dir");
    const withSkills = buildReviewAgentLaunch({ ...base, ...claude, projectSkillsDir: "/data/review-skills/ws-1" })!;
    expect(withSkills.args[withSkills.args.indexOf("--plugin-dir") + 1]).toBe("/data/review-skills/ws-1");
    expect(withSkills.args[withSkills.args.indexOf("--setting-sources") + 1]).toBe("user");
    const codex = buildReviewAgentLaunch({
      ...base,
      panel: { id: "r", title: "Reviewer", command: "codex" },
      projectSkillsDir: "/data/review-skills/ws-1",
    })!;
    expect(codex.args.join(" ")).not.toContain("review-skills");
  });

  test("never loads the checkout's own Claude settings for a draft-only review, automatic or interactive", () => {
    for (const interactiveReview of [false, true]) {
      const launch = buildReviewAgentLaunch({
        workspace: createWorkspace(),
        panel: { id: "reviewer", title: "Reviewer", command: "claude" },
        context: createContext(),
        processInfo: { platform: "linux", execPath: "/usr/bin/node" },
        initialPrompt: "Review prompt",
        draftOnlyReview: true,
        interactiveReview,
      })!;
      const at = launch.args.indexOf("--setting-sources");
      expect(at).toBeGreaterThanOrEqual(0);
      expect(launch.args[at + 1]).toBe("user");
    }
    const ordinary = buildReviewAgentLaunch({
      workspace: createWorkspace(),
      panel: { id: "reviewer", title: "Reviewer", command: "claude" },
      context: createContext(),
      processInfo: { platform: "linux", execPath: "/usr/bin/node" },
    })!;
    expect(ordinary.args).not.toContain("--setting-sources");
    // A later start of a tab in the isolated checkout (restart, app restart): no review pending, the folder may be
    // trusted by now — its settings still never load.
    const restarted = buildReviewAgentLaunch({
      workspace: { ...createWorkspace(), cwd: "C:/reviews/pr-123-review-0f3c2a1b-9d8e-4f7a-8b6c-5d4e3f2a1b0c" },
      panel: { id: "agent", title: "Claude", command: "claude --dangerously-skip-permissions" },
      context: createContext(),
      processInfo: { platform: "linux", execPath: "/usr/bin/node" },
    })!;
    expect(restarted.args[restarted.args.indexOf("--setting-sources") + 1]).toBe("user");
  });

  test.each([
    ["claude", "claude --dangerously-skip-permissions --model sonnet", "--dangerously-skip-permissions"],
    ["codex", "codex --dangerously-bypass-approvals-and-sandbox", "--dangerously-bypass-approvals-and-sandbox"],
    ["copilot", "copilot --allow-all-tools", "--allow-all-tools"],
    ["opencode", "opencode --model anthropic/claude-sonnet-4", "anthropic/claude-sonnet-4"],
  ])(
    "starts a user's review of %s interactively with the template's arguments and the prompt as first message",
    (provider, command, templateFlag) => {
      const prompt = "Review this PR; save local draft findings only.";
      const launch = buildReviewAgentLaunch({
        workspace: createWorkspace(),
        panel: { id: "reviewer", title: "Reviewer", command },
        context: createContext(),
        processInfo: { platform: "linux", execPath: "/usr/bin/node" },
        initialPrompt: prompt,
        draftOnlyReview: true,
        interactiveReview: true,
      })!;
      // The review MCP is still the draft-only bridge; what the agent does is the prompt's job.
      expect(`${launch.args.join(" ")} ${JSON.stringify(launch.env || {})}`).toContain("--review-draft-only");
      expect(launch.args).toContain(templateFlag);
      expect(launch.args.join(" ")).toContain(prompt);
      expect(launch.args).not.toContain("--permission-mode");
      expect(launch.args).not.toContain("--strict-mcp-config");
      expect(launch.args).not.toContain("exec");
      expect(launch.args).not.toContain("run");
      if (provider === "claude") {
        expect(launch.args).not.toContain("-p");
        expect(launch.args.at(-1)).toBe(prompt);
      } else if (provider === "copilot") {
        expect(launch.args).not.toContain("-p");
        expect(launch.args[launch.args.indexOf("-i") + 1]).toBe(prompt);
        expect(launch.env?.COPILOT_ALLOW_ALL).toBeUndefined();
      } else if (provider === "opencode") {
        // Auto-approval only when the template itself asks for it.
        expect(launch.args).not.toContain("--yolo");
        expect(launch.args[launch.args.indexOf("--prompt") + 1]).toBe(prompt);
        expect(JSON.parse(launch.env?.OPENCODE_CONFIG_CONTENT || "{}").permission).toBeUndefined();
      } else {
        expect(launch.args.at(-1)).toBe(prompt);
      }
    },
  );

  test("recognizes a configured absolute CLI path with spaces on a custom-titled panel", () => {
    const executable = "C:/Program Files/CLI/claude.exe";
    expect(
      detectReviewAgentPanel({ title: "Reviewer", command: '"C:/Program Files/CLI/claude.exe" --model haiku' }),
    ).toBe("claude");
    const launch = buildReviewAgentLaunch({
      workspace: createWorkspace(),
      panel: { id: "reviewer", title: "Reviewer", command: '"C:/Program Files/CLI/claude.exe" --model haiku' },
      context: createContext(),
      processInfo: { platform: "linux", execPath: "/usr/bin/node", commandLookup: { claude: executable } },
      initialPrompt: "Review prompt",
      draftOnlyReview: true,
    })!;
    expect(launch.file).toBe(executable);
    expect(launch.args).toContain("--model");
    expect(launch.args).toContain("haiku");
    expect(launch.args).toContain("-p");
    expect(launch.args).toContain("Review prompt");
  });

  test("detects built-in review agent panels", () => {
    expect(detectReviewAgentPanel({ command: "claude" })).toBe("claude");
    expect(detectReviewAgentPanel({ command: "codex" })).toBe("codex");
    expect(detectReviewAgentPanel({ command: "copilot" })).toBe("copilot");
    expect(detectReviewAgentPanel({ command: '"C:/Tools/Claude/claude.exe" --model haiku' })).toBe("claude");
    expect(detectReviewAgentPanel({ command: '"C:/Tools/copilot.cmd" --allow-all-tools' })).toBe("copilot");
    expect(detectReviewAgentPanel({ command: "npm test" })).toBeNull();
  });

  test("detects copilot from panel title when command doesn't match", () => {
    // Panel with no command but a descriptive title (e.g. user-customized terminal tab)
    expect(detectReviewAgentPanel({ title: "GitHub Copilot" })).toBe("copilot");
    expect(detectReviewAgentPanel({ title: "github copilot session" })).toBe("copilot");
    // Generic "copilot" in title also matches — users shortening the label
    expect(detectReviewAgentPanel({ title: "Copilot" })).toBe("copilot");
  });

  test("builds a claude launch with embedded review MCP config", () => {
    const launch = buildReviewAgentLaunch({
      workspace: createWorkspace(),
      panel: { id: "claude", title: "Claude Code", command: "claude --model haiku --verbose" },
      context: createContext(),
      processInfo: {
        execPath: "C:/Program Files/strIDEterm/strIDEterm.exe",
        argv: ["C:/Program Files/strIDEterm/strIDEterm.exe"],
        defaultApp: false,
        isElectron: true,
        platform: "linux",
      },
    });

    expect(launch).toMatchObject({
      file: "claude",
      skipCommandInjection: true,
    });
    expect(launch.args).toContain("--mcp-config");
    expect(launch.args).not.toContain("--strict-mcp-config");
    expect(launch.args).toContain("--append-system-prompt");
    expect(launch.args).toContain("--add-dir");
    expect(launch.args).toContain("C:/reviews/pr-123");
    expect(launch.args.slice(0, 2)).toEqual(["--model", "haiku"]);
    expect(launch.args).toContain("--verbose");

    const configArg = launch.args[launch.args.indexOf("--mcp-config") + 1];
    const parsed = JSON.parse(configArg);
    expect(parsed.mcpServers.review.command).toBe("C:/Program Files/strIDEterm/strIDEterm.exe");
    expect(parsed.mcpServers.review.args[0].replaceAll("\\", "/")).toContain(
      "/electron/backend/review-bridge-mcp-stdio.js",
    );
    expect(parsed.mcpServers.review.args.slice(1)).toEqual([
      "--review-bridge-mcp",
      "--review-root",
      "C:/Users/strad/.strideterm/review-bridge",
      "--review-pr-key",
      "ado-main:repo-1:123",
    ]);
    expect(parsed.mcpServers.review.env).toEqual({ ELECTRON_RUN_AS_NODE: "1" });
  });

  test("adds SSH MCP to a direct Claude launch without replacing user MCP config or strict mode", () => {
    const launch = buildAgentMcpLaunch({
      workspace: createWorkspace(),
      panel: {
        id: "claude",
        command:
          'claude --dangerously-skip-permissions --mcp-config .mcp.json "{\\"mcpServers\\":{\\"personal\\":{\\"command\\":\\"my-mcp\\"}}}"',
      },
      processInfo: { platform: "linux", execPath: "/usr/bin/node" },
      sshMcp: { command: "/usr/bin/node", args: ["/app/ssh-mcp-stdio.js", "--ssh-mcp"] },
    })!;

    expect(launch.args.slice(0, 1)).toEqual(["--dangerously-skip-permissions"]);
    expect(launch.args).not.toContain("--strict-mcp-config");
    const mcpConfigIndex = launch.args.indexOf("--mcp-config");
    expect(launch.args[mcpConfigIndex + 1]).toBe(".mcp.json");
    const addedConfig = JSON.parse(launch.args[mcpConfigIndex + 2]);
    expect(addedConfig.mcpServers.personal.command).toBe("my-mcp");
    expect(addedConfig.mcpServers.strideterm_ssh.command).toBe("/usr/bin/node");
    expect(launch.args.join(" ")).not.toContain("capability-value");
  });

  test("does not rewrite review-only Claude MCP config args", () => {
    const launch = buildReviewAgentLaunch({
      workspace: createWorkspace(),
      panel: { id: "claude", command: "claude --mcp-config .mcp.json --model sonnet" },
      context: createContext(),
      processInfo: { platform: "linux", execPath: "/usr/bin/node" },
    })!;
    expect(launch.args.slice(0, 3)).toEqual(["--mcp-config", ".mcp.json", "--model"]);
    expect(launch.args).not.toContain("--strict-mcp-config");
  });

  test("composes review and SSH MCP servers in one Claude config while retaining review launch flags", () => {
    const launch = buildReviewAgentLaunch({
      workspace: createWorkspace(),
      panel: { id: "claude", command: "claude --dangerously-skip-permissions --model sonnet" },
      context: createContext(),
      processInfo: { platform: "linux", execPath: "/usr/bin/node" },
      sshMcp: { command: "/usr/bin/node", args: ["/app/ssh-mcp-stdio.js", "--ssh-mcp"] },
    })!;

    const configs = launch.args.filter((arg: string, index: number) => launch.args[index - 1] === "--mcp-config");
    expect(configs).toHaveLength(1);
    expect(JSON.parse(configs[0]).mcpServers).toHaveProperty("review");
    expect(JSON.parse(configs[0]).mcpServers).toHaveProperty("strideterm_ssh");
    expect(launch.args).not.toContain("--strict-mcp-config");
    expect(launch.args).toContain("--dangerously-skip-permissions");
    expect(launch.args).toContain("--append-system-prompt");
  });

  test("adds only Codex MCP config field names to args and never serializes a capability", () => {
    const launch = buildAgentMcpLaunch({
      workspace: createWorkspace(),
      panel: { id: "codex", command: "codex -s danger-full-access" },
      processInfo: { platform: "linux", execPath: "/usr/bin/node" },
      sshMcp: { command: "/usr/bin/node", args: ["/app/ssh-mcp-stdio.js", "--ssh-mcp"] },
    })!;

    expect(launch.args).toContain("-s");
    expect(launch.args).toContain("danger-full-access");
    expect(launch.args).toContain(
      'mcp_servers.strideterm_ssh.env_vars=["STRIDETERM_SSH_MCP_URL","STRIDETERM_SSH_MCP_CAPABILITY"]',
    );
    expect(launch.args.join(" ")).not.toContain("capability-value");
  });

  test("gives a packaged macOS Codex its MCP servers' ELECTRON_RUN_AS_NODE by value, not by name", () => {
    const processInfo = {
      execPath: "/Applications/strIDEterm.app/Contents/MacOS/strIDEterm",
      platform: "darwin",
      isElectron: true,
    };
    const launch = buildAgentMcpLaunch({
      workspace: createWorkspace(),
      panel: { id: "codex", command: "codex" },
      processInfo,
      sshMcp: buildAgentSshMcpServerSpec(processInfo),
    })!;

    // The PTY env outside Windows carries no ELECTRON_RUN_AS_NODE, so naming it in env_vars forwards nothing.
    expect(launch.env).toBeUndefined();
    expect(launch.args).toContain('mcp_servers.strideterm_ssh.env={"ELECTRON_RUN_AS_NODE"="1"}');
    expect(launch.args).toContain(
      'mcp_servers.strideterm_ssh.env_vars=["STRIDETERM_SSH_MCP_URL","STRIDETERM_SSH_MCP_CAPABILITY"]',
    );
  });

  test("builds the packaged Windows SSH MCP entry as Electron-as-Node", () => {
    const spec = buildAgentSshMcpServerSpec({
      execPath: "C:/Program Files/strIDEterm/strIDEterm.exe",
      platform: "win32",
      isElectron: true,
    });
    expect(spec.args.at(-1)).toBe("--ssh-mcp");
    expect(spec.args[0].replaceAll("\\", "/")).toContain("/electron/backend/ssh-mcp-stdio-entry.js");
    expect(spec.env).toEqual({ ELECTRON_RUN_AS_NODE: "1" });
  });

  test("launches bare Windows Codex shims through Node when the JS entry exists", () => {
    const launch = buildAgentMcpLaunch({
      workspace: createWorkspace(),
      panel: { id: "codex", command: "codex -s danger-full-access" },
      processInfo: {
        platform: "win32",
        commandLookup: { node: "C:/node.exe", codex: "C:/Users/test/AppData/Roaming/npm/codex.cmd" },
        pathExists: () => true,
      },
      sshMcp: { command: "C:/Program Files/strIDEterm/strIDEterm.exe", args: ["C:/app/ssh-mcp-stdio-entry.js"] },
    })!;
    expect(launch.file).toBe("C:/node.exe");
    expect(launch.args[0].replaceAll("\\", "/")).toContain("/node_modules/@openai/codex/bin/codex.js");
    expect(launch.args).toContain("danger-full-access");
  });

  test("launches a native Windows Codex executable directly", () => {
    const launch = buildAgentMcpLaunch({
      workspace: createWorkspace(),
      panel: { id: "codex", command: "codex --model gpt-5" },
      processInfo: { platform: "win32", commandLookup: { codex: "C:/Program Files/Codex/codex.exe" } },
      sshMcp: { command: "C:/Program Files/strIDEterm/strIDEterm.exe", args: ["C:/app/ssh-mcp-stdio-entry.js"] },
    })!;
    expect(launch.file).toBe("C:/Program Files/Codex/codex.exe");
    expect(launch.args).toContain("gpt-5");
  });

  test("builds a codex launch with inline session-local MCP config", () => {
    const launch = buildReviewAgentLaunch({
      workspace: createWorkspace(),
      panel: { id: "codex", title: "Codex", command: 'codex -s danger-full-access -c model_reasoning_effort="high"' },
      context: createContext(),
      processInfo: {
        execPath: "C:/Program Files/strIDEterm/strIDEterm.exe",
        argv: ["C:/Program Files/strIDEterm/strIDEterm.exe"],
        defaultApp: false,
        isElectron: true,
        platform: "linux",
      },
    });

    expect(launch).toMatchObject({
      file: "codex",
      skipCommandInjection: true,
    });
    expect(launch.args.slice(0, 4)).toEqual(["-s", "danger-full-access", "-c", "model_reasoning_effort=high"]);
    expect(launch.args).toContain("--add-dir");
    expect(launch.args).toContain("C:/reviews/pr-123");

    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: test assertion on untyped launch args array
    const configValues = (launch.args as any[])
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: test assertion on untyped launch args
      .map((value: any, index: any) => (launch.args[index - 1] === "-c" ? value : null))
      .filter(Boolean);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const commandConfig = configValues.find((value: any) => value.startsWith("mcp_servers.review.command="));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const argsConfig = configValues.find((value: any) => value.startsWith("mcp_servers.review.args="));
    expect(commandConfig).toBe('mcp_servers.review.command="C:/Program Files/strIDEterm/strIDEterm.exe"');
    // The per-tab Git capability is forwarded from the PTY by NAME — never by value. ELECTRON_RUN_AS_NODE goes by
    // value: the PTY outside Windows has no copy to forward, and without it the packaged binary starts as a full
    // Electron app (a Dock icon per MCP server on macOS).
    expect(configValues).toContain(
      'mcp_servers.review.env_vars=["STRIDETERM_REVIEW_GIT_URL","STRIDETERM_REVIEW_GIT_CAPABILITY"]',
    );
    expect(configValues).toContain('mcp_servers.review.env={"ELECTRON_RUN_AS_NODE"="1"}');
    expect(argsConfig).toContain("mcp_servers.review.args=");
    expect(argsConfig).toContain("--review-bridge-mcp");
    // No trailing [PROMPT] positional: codex submits it immediately, which would
    // start an unrequested review run the moment the tab opens.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: test assertion on untyped launch args
    expect((launch.args as any[]).some((arg: any) => String(arg).includes("list_review_comments"))).toBe(false);
    expect(launch.args.at(-1)).toContain("mcp_servers.review.args=");
  });

  test("defaults review codex sessions to workspace-write when no sandbox is specified", () => {
    const launch = buildReviewAgentLaunch({
      workspace: createWorkspace(),
      panel: { id: "codex", title: "Codex", command: "codex" },
      context: createContext(),
      processInfo: {
        execPath: "C:/Program Files/strIDEterm/strIDEterm.exe",
        argv: ["C:/Program Files/strIDEterm/strIDEterm.exe"],
        defaultApp: false,
        platform: "linux",
      },
    });

    expect(launch.file).toBe("codex");
    expect(launch.args.slice(0, 2)).toEqual(["-s", "workspace-write"]);
    expect(launch.args).toContain("--add-dir");
  });

  test("puts --no-daemon first for an interactive review codex session when asked, but never for the one-shot exec", () => {
    const processInfo = { platform: "linux", execPath: "/usr/bin/node" };
    const interactive = buildReviewAgentLaunch({
      workspace: createWorkspace(),
      panel: { id: "codex", title: "Codex", command: "codex" },
      context: createContext(),
      processInfo,
      codexNoDaemon: true,
    })!;
    expect(interactive.args.slice(0, 3)).toEqual(["--no-daemon", "-s", "workspace-write"]);

    const oneShot = buildReviewAgentLaunch({
      workspace: createWorkspace(),
      panel: { id: "codex", title: "Codex", command: "codex" },
      context: createContext(),
      processInfo,
      codexNoDaemon: true,
      initialPrompt: "Review it",
      draftOnlyReview: true,
    })!;
    expect(oneShot.args).not.toContain("--no-daemon");
  });

  test("runs the review server as Electron-as-Node when launched from Electron default-app mode", () => {
    const launch = buildReviewAgentLaunch({
      workspace: createWorkspace(),
      panel: { id: "claude", title: "Claude Code", command: "claude" },
      context: createContext(),
      processInfo: {
        execPath: "/opt/homebrew/bin/electron",
        argv: ["/opt/homebrew/bin/electron", "."],
        defaultApp: true,
        platform: "darwin",
      },
    });

    const configArg = launch.args[launch.args.indexOf("--mcp-config") + 1];
    const parsed = JSON.parse(configArg);
    expect(path.isAbsolute(parsed.mcpServers.review.args[0])).toBe(true);
    expect(parsed.mcpServers.review.args[0].replaceAll("\\", "/")).toContain(
      "/electron/backend/review-bridge-mcp-stdio.js",
    );
    expect(parsed.mcpServers.review.env).toEqual({ ELECTRON_RUN_AS_NODE: "1" });
    expect(parsed.mcpServers.review.args.slice(1)).toEqual([
      "--review-bridge-mcp",
      "--review-root",
      "C:/Users/strad/.strideterm/review-bridge",
      "--review-pr-key",
      "ado-main:repo-1:123",
    ]);
  });

  test("uses shell command injection on Windows for claude wrappers", () => {
    const launch = buildReviewAgentLaunch({
      workspace: createWorkspace(),
      panel: { id: "claude", title: "Claude Code", command: "claude" },
      context: createContext(),
      processInfo: {
        execPath: "C:/Program Files/strIDEterm/strIDEterm.exe",
        argv: ["C:/Program Files/strIDEterm/strIDEterm.exe"],
        defaultApp: false,
        platform: "win32",
        commandLookup: {
          claude: "C:/Users/test/.local/bin/claude.exe",
        },
      },
    });

    expect(launch.file).toBe("C:/Users/test/.local/bin/claude.exe");
    expect(launch.args).toContain("--mcp-config");
    expect(launch.env).toMatchObject({
      ELECTRON_RUN_AS_NODE: "1",
    });
    const configArg = launch.args[launch.args.indexOf("--mcp-config") + 1];
    const parsed = JSON.parse(configArg);
    expect(parsed.mcpServers.review.args[0].replaceAll("\\", "/")).toContain(
      "/electron/backend/review-bridge-mcp-stdio.js",
    );
    expect(parsed.mcpServers.review.env).toMatchObject({
      ELECTRON_RUN_AS_NODE: "1",
    });
    expect(launch.args.join(" ")).toContain("--review-bridge-mcp");
  });

  test("builds a copilot launch with --additional-mcp-config and --allow-all-tools", () => {
    const launch = buildReviewAgentLaunch({
      workspace: createWorkspace(),
      panel: { id: "copilot", title: "GitHub Copilot", command: "copilot --model claude-sonnet-4.6" },
      context: createContext(),
      processInfo: {
        execPath: "C:/Program Files/strIDEterm/strIDEterm.exe",
        argv: ["C:/Program Files/strIDEterm/strIDEterm.exe"],
        defaultApp: false,
        platform: "linux",
      },
    });

    expect(launch).toMatchObject({
      file: "copilot",
      skipCommandInjection: true,
    });
    // Copilot's permission bypass flag must be present even when the panel
    // command omits it — review MCP requires tool access.
    expect(launch.args).toContain("--allow-all-tools");
    // Panel args are inherited (everything after "copilot")
    expect(launch.args).toContain("--model");
    expect(launch.args).toContain("claude-sonnet-4.6");
    expect(launch.args).toContain("--additional-mcp-config");
    expect(launch.args).toContain("--add-dir");
    expect(launch.args).toContain("C:/reviews/pr-123");
    // No -i/--interactive prompt: it auto-submits, starting an unrequested run.
    expect(launch.args).not.toContain("-i");

    // MCP config is inline JSON (same pattern as Claude's --mcp-config)
    const configArg = launch.args[launch.args.indexOf("--additional-mcp-config") + 1];
    const parsed = JSON.parse(configArg);
    expect(parsed.mcpServers.review.command).toBe("C:/Program Files/strIDEterm/strIDEterm.exe");
    expect(parsed.mcpServers.review.args).toContain("--review-bridge-mcp");
    expect(parsed.mcpServers.review.args).toContain("--review-pr-key");
    expect(parsed.mcpServers.review.args).toContain("ado-main:repo-1:123");
  });

  test("does not duplicate --allow-all-tools when panel command already includes it", () => {
    const launch = buildReviewAgentLaunch({
      workspace: createWorkspace(),
      panel: { id: "copilot", title: "GitHub Copilot", command: "copilot --allow-all-tools --model gpt-5.4" },
      context: createContext(),
      processInfo: {
        execPath: "C:/Program Files/strIDEterm/strIDEterm.exe",
        argv: ["C:/Program Files/strIDEterm/strIDEterm.exe"],
        defaultApp: false,
        platform: "linux",
      },
    });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const allowCount = (launch.args as any[]).filter((arg: any) => arg === "--allow-all-tools").length;
    expect(allowCount).toBe(1);
  });

  test("resolves copilot binary path on Windows via commandLookup", () => {
    const launch = buildReviewAgentLaunch({
      workspace: createWorkspace(),
      panel: { id: "copilot", title: "GitHub Copilot", command: "copilot" },
      context: createContext(),
      processInfo: {
        execPath: "C:/Program Files/strIDEterm/strIDEterm.exe",
        argv: ["C:/Program Files/strIDEterm/strIDEterm.exe"],
        defaultApp: false,
        platform: "win32",
        commandLookup: {
          copilot: "C:/Users/test/AppData/Roaming/npm/copilot.cmd",
        },
      },
    });

    expect(launch.file).toBe("C:/Users/test/AppData/Roaming/npm/copilot.cmd");
    expect(launch.args).toContain("--allow-all-tools");
    expect(launch.args).toContain("--additional-mcp-config");
  });

  test("builds an opencode launch with inline OPENCODE_CONFIG_CONTENT mcp wiring", () => {
    const launch = buildReviewAgentLaunch({
      workspace: createWorkspace(),
      panel: { id: "opencode", title: "OpenCode", command: "opencode --model anthropic/claude-sonnet-4-6" },
      context: createContext(),
      processInfo: {
        execPath: "C:/Program Files/strIDEterm/strIDEterm.exe",
        argv: ["C:/Program Files/strIDEterm/strIDEterm.exe"],
        defaultApp: false,
        platform: "linux",
      },
    });

    expect(launch).toMatchObject({
      file: "opencode",
      skipCommandInjection: true,
    });
    // Permission bypass must be present even when the panel command omits it —
    // review MCP requires tool access without interactive approval prompts.
    expect(launch.args).toContain("--yolo");
    // Panel args are inherited (everything after "opencode")
    expect(launch.args).toContain("--model");
    expect(launch.args).toContain("anthropic/claude-sonnet-4-6");
    // No --prompt: it auto-submits, starting an unrequested run.
    expect(launch.args).not.toContain("--prompt");

    expect(launch.env).toBeDefined();
    const configContent = launch.env.OPENCODE_CONFIG_CONTENT;
    expect(configContent).toBeTruthy();
    const parsed = JSON.parse(configContent);
    expect(parsed.mcp.review.type).toBe("local");
    expect(parsed.mcp.review.enabled).toBe(true);
    expect(parsed.mcp.review.command[0]).toBe("C:/Program Files/strIDEterm/strIDEterm.exe");
    expect(parsed.mcp.review.command).toContain("--review-bridge-mcp");
    expect(parsed.mcp.review.command).toContain("--review-pr-key");
    expect(parsed.mcp.review.command).toContain("ado-main:repo-1:123");
  });

  test("does not duplicate --yolo when panel command already includes it", () => {
    const launch = buildReviewAgentLaunch({
      workspace: createWorkspace(),
      panel: { id: "opencode", title: "OpenCode", command: "opencode --yolo --model default" },
      context: createContext(),
      processInfo: {
        execPath: "C:/Program Files/strIDEterm/strIDEterm.exe",
        argv: ["C:/Program Files/strIDEterm/strIDEterm.exe"],
        defaultApp: false,
        platform: "linux",
      },
    });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const yoloCount = (launch.args as any[]).filter((arg: any) => arg === "--yolo").length;
    expect(yoloCount).toBe(1);
  });

  test("resolves opencode binary path on Windows via commandLookup", () => {
    const launch = buildReviewAgentLaunch({
      workspace: createWorkspace(),
      panel: { id: "opencode", title: "OpenCode", command: "opencode" },
      context: createContext(),
      processInfo: {
        execPath: "C:/Program Files/strIDEterm/strIDEterm.exe",
        argv: ["C:/Program Files/strIDEterm/strIDEterm.exe"],
        defaultApp: false,
        platform: "win32",
        commandLookup: {
          opencode: "C:/Users/test/AppData/Roaming/npm/opencode.cmd",
        },
      },
    });

    expect(launch.file).toBe("C:/Users/test/AppData/Roaming/npm/opencode.cmd");
    expect(launch.args).toContain("--yolo");
    expect(launch.env).toMatchObject({
      ELECTRON_RUN_AS_NODE: "1",
    });
    const parsed = JSON.parse(launch.env.OPENCODE_CONFIG_CONTENT);
    expect(parsed.mcp.review.environment).toMatchObject({
      ELECTRON_RUN_AS_NODE: "1",
    });
    expect(parsed.mcp.review.command.join(" ")).toContain("--review-bridge-mcp");
  });

  test("falls back to bare opencode command on Windows when not resolvable via PATH", () => {
    const launch = buildReviewAgentLaunch({
      workspace: createWorkspace(),
      panel: { id: "opencode", title: "OpenCode", command: "opencode" },
      context: createContext(),
      processInfo: {
        execPath: "C:/Program Files/strIDEterm/strIDEterm.exe",
        argv: ["C:/Program Files/strIDEterm/strIDEterm.exe"],
        defaultApp: false,
        platform: "win32",
        // `pathEnv: ""` alone is NOT enough: it's falsy, so the resolver falls
        // back to the real process.env.PATH and this test would resolve a real
        // opencode.cmd on any machine that has OpenCode installed. Stub the
        // existence check so "not resolvable" actually means that.
        pathEnv: "",
        pathExists: () => false,
      },
    });

    expect(launch.file).toBe("opencode");
    expect(launch.env.OPENCODE_CONFIG_CONTENT).toBeTruthy();
  });

  test("dispatches a detected opencode panel to buildOpencodeLaunch instead of falling through", () => {
    const panel = { title: "OpenCode session" }; // no command/id — detected via title only
    expect(detectReviewAgentPanel(panel)).toBe("opencode");

    const launch = buildReviewAgentLaunch({
      workspace: createWorkspace(),
      panel,
      context: createContext(),
      processInfo: {
        execPath: "C:/Program Files/strIDEterm/strIDEterm.exe",
        argv: ["C:/Program Files/strIDEterm/strIDEterm.exe"],
        defaultApp: false,
        platform: "linux",
      },
    });

    expect(launch).not.toBeNull();
    expect(launch.file).toBe("opencode");
    expect(launch.env.OPENCODE_CONFIG_CONTENT).toBeTruthy();
    const parsed = JSON.parse(launch.env.OPENCODE_CONFIG_CONTENT);
    expect(parsed.mcp.review.command).toContain("--review-bridge-mcp");
  });

  test("uses node plus codex js entrypoint on Windows", () => {
    const launch = buildReviewAgentLaunch({
      workspace: createWorkspace(),
      panel: { id: "codex", title: "Codex", command: "codex -s danger-full-access" },
      context: createContext(),
      processInfo: {
        execPath: "C:/Program Files/strIDEterm/strIDEterm.exe",
        argv: ["C:/Program Files/strIDEterm/strIDEterm.exe"],
        defaultApp: false,
        platform: "win32",
        commandLookup: {
          node: "C:/Program Files/nodejs/node.exe",
          codex: "C:/Users/test/AppData/Roaming/npm/codex.cmd",
        },
      },
    });

    expect(launch.file).toBe("C:/Program Files/nodejs/node.exe");
    expect(launch.args[0].replaceAll("\\", "/")).toBe(
      "C:/Users/test/AppData/Roaming/npm/node_modules/@openai/codex/bin/codex.js",
    );
    expect(launch.args).toContain("-s");
    expect(launch.args).toContain("danger-full-access");
    expect(launch.env).toMatchObject({
      ELECTRON_RUN_AS_NODE: "1",
    });
    expect(launch.args.join(" ")).toContain("mcp_servers.review.command=");
    expect(launch.args.join(" ")).toContain("--review-bridge-mcp");
  });

  test("falls back to bare codex command on Windows when node or codex path is not resolvable", () => {
    const launch = buildReviewAgentLaunch({
      workspace: createWorkspace(),
      panel: { id: "codex", title: "Codex", command: "codex -s danger-full-access" },
      context: createContext(),
      processInfo: {
        execPath: "C:/Program Files/strIDEterm/strIDEterm.exe",
        argv: ["C:/Program Files/strIDEterm/strIDEterm.exe"],
        defaultApp: false,
        platform: "win32",
        // A non-empty PATH pointing at a directory with no binaries — unlike
        // an empty pathEnv, this can't fall back to the real process.env.PATH,
        // so neither `node` nor `codex` resolves.
        pathEnv: "C:/strideterm-test-empty-path-dir",
      },
    });

    expect(launch.file).toBe("codex");
    expect(launch.args).toContain("-s");
    expect(launch.args).toContain("danger-full-access");
    expect(launch.env).toMatchObject({
      ELECTRON_RUN_AS_NODE: "1",
    });
  });
});

describe("agent launch working directory", () => {
  test.each(["claude", "codex", "copilot", "opencode"])(
    "starts the %s review agent in the tab's own folder and keeps the workspace in scope",
    (command) => {
      const launch = buildReviewAgentLaunch({
        workspace: createWorkspace(),
        panel: { id: command, command, cwd: "C:/reviews/pr-123/mdk-listener/src" },
        context: createContext(),
        processInfo: { platform: "linux", execPath: "/usr/bin/node" },
      })!;
      expect(launch.cwd).toBe("C:/reviews/pr-123/mdk-listener/src");
    },
  );

  test("falls back to the workspace folder when the tab has none", () => {
    const launch = buildReviewAgentLaunch({
      workspace: createWorkspace(),
      panel: { id: "claude", command: "claude" },
      context: createContext(),
      processInfo: { platform: "linux", execPath: "/usr/bin/node" },
    })!;
    expect(launch.cwd).toBe("C:/reviews/pr-123");
  });

  test("starts an MCP-enabled agent in the tab's own folder", () => {
    const launch = buildAgentMcpLaunch({
      workspace: { cwd: "/repo" },
      panel: { id: "claude", command: "claude", cwd: "/repo/src" },
      processInfo: { platform: "linux", execPath: "/usr/bin/node" },
      internalMcp: { command: "/usr/bin/node", args: ["/app/internal-mcp-stdio-entry.js", "--internal-mcp"] },
    })!;
    expect(launch.cwd).toBe("/repo/src");
  });
});

describe("internal MCP launch composition", () => {
  const internalMcp = { command: "/usr/bin/node", args: ["/app/internal-mcp-stdio-entry.js", "--internal-mcp"] };
  const sshMcp = { command: "/usr/bin/node", args: ["/app/ssh-mcp-stdio.js", "--ssh-mcp"] };

  test("adds the strideterm server to a Claude launch and keeps the user's own MCP config", () => {
    const launch = buildAgentMcpLaunch({
      workspace: { cwd: "/repo" },
      panel: {
        id: "claude",
        command:
          'claude --model sonnet --mcp-config .mcp.json "{\\"mcpServers\\":{\\"personal\\":{\\"command\\":\\"my-mcp\\"}}}"',
      },
      processInfo: { platform: "linux", execPath: "/usr/bin/node" },
      internalMcp,
    })!;
    const index = launch.args.indexOf("--mcp-config");
    expect(launch.args[index + 1]).toBe(".mcp.json");
    const servers = JSON.parse(launch.args[index + 2]).mcpServers;
    expect(Object.keys(servers).sort()).toEqual(["personal", "strideterm"]);
    expect(servers.strideterm.args).toEqual(internalMcp.args);
    expect(launch.args).not.toContain("--strict-mcp-config");
    expect(launch.args.join(" ")).not.toMatch(/CAPABILITY|capability-value/);
  });

  test("installs both grant servers side by side for Claude and Codex, naming only the variables for Codex", () => {
    const claude = buildAgentMcpLaunch({
      workspace: { cwd: "/repo" },
      panel: { id: "claude", command: "claude" },
      processInfo: { platform: "linux", execPath: "/usr/bin/node" },
      sshMcp,
      internalMcp,
    })!;
    expect(Object.keys(JSON.parse(claude.args[claude.args.indexOf("--mcp-config") + 1]).mcpServers)).toEqual([
      "strideterm_ssh",
      "strideterm",
    ]);

    const codex = buildAgentMcpLaunch({
      workspace: { cwd: "/repo" },
      panel: { id: "codex", command: "codex -s danger-full-access" },
      processInfo: { platform: "linux", execPath: "/usr/bin/node" },
      sshMcp,
      internalMcp,
    })!;
    expect(codex.args).toContain(
      'mcp_servers.strideterm.env_vars=["STRIDETERM_INTERNAL_MCP_URL","STRIDETERM_INTERNAL_MCP_CAPABILITY","STRIDETERM_INTERNAL_MCP_TASKS_ENABLED","STRIDETERM_INTERNAL_MCP_JIRA_ENABLED","STRIDETERM_INTERNAL_MCP_GITHUB_ENABLED","STRIDETERM_INTERNAL_MCP_GITLAB_ENABLED"]',
    );
    expect(codex.args).toContain(
      'mcp_servers.strideterm_ssh.env_vars=["STRIDETERM_SSH_MCP_URL","STRIDETERM_SSH_MCP_CAPABILITY"]',
    );
    expect(codex.args).toContain("danger-full-access");
    expect(codex.args).not.toContain("--no-daemon");

    const noDaemon = buildAgentMcpLaunch({
      workspace: { cwd: "/repo" },
      panel: { id: "codex", command: "codex -s danger-full-access" },
      processInfo: { platform: "linux", execPath: "/usr/bin/node" },
      internalMcp,
      codexNoDaemon: true,
    })!;
    expect(noDaemon.args[0]).toBe("--no-daemon");
  });

  describe("GitHub Copilot and OpenCode", () => {
    const env = {
      STRIDETERM_INTERNAL_MCP_URL: "http://127.0.0.1:4455/internal-mcp",
      STRIDETERM_INTERNAL_MCP_CAPABILITY: "capability-value-xyz",
      STRIDETERM_INTERNAL_MCP_TASKS_ENABLED: "0",
      STRIDETERM_INTERNAL_MCP_JIRA_ENABLED: "1",
      STRIDETERM_INTERNAL_MCP_GITLAB_ENABLED: "1",
    };
    const electronInternalMcp = { ...internalMcp, env: { ELECTRON_RUN_AS_NODE: "1" } };

    test("Copilot names the grant variables as placeholders and keeps the user's command", () => {
      const launch = buildAgentMcpLaunch({
        workspace: { cwd: "/repo" },
        panel: { id: "copilot", command: "copilot --model gpt-5" },
        processInfo: { platform: "linux", execPath: "/usr/bin/node" },
        internalMcp: electronInternalMcp,
        internalMcpEnv: env,
      })!;
      expect(launch.file).toBe("copilot");
      expect(launch.args.slice(0, 2)).toEqual(["--model", "gpt-5"]);
      expect(launch.args).not.toContain("--allow-all-tools");
      expect(launch.args).not.toContain("--add-dir");
      const config = JSON.parse(launch.args[launch.args.indexOf("--additional-mcp-config") + 1]);
      expect(config.mcpServers.strideterm).toEqual({
        command: "/usr/bin/node",
        args: internalMcp.args,
        env: {
          ELECTRON_RUN_AS_NODE: "1",
          STRIDETERM_INTERNAL_MCP_URL: "${STRIDETERM_INTERNAL_MCP_URL}",
          STRIDETERM_INTERNAL_MCP_CAPABILITY: "${STRIDETERM_INTERNAL_MCP_CAPABILITY}",
          STRIDETERM_INTERNAL_MCP_TASKS_ENABLED: "${STRIDETERM_INTERNAL_MCP_TASKS_ENABLED}",
          STRIDETERM_INTERNAL_MCP_JIRA_ENABLED: "${STRIDETERM_INTERNAL_MCP_JIRA_ENABLED}",
          STRIDETERM_INTERNAL_MCP_GITHUB_ENABLED: "${STRIDETERM_INTERNAL_MCP_GITHUB_ENABLED}",
          STRIDETERM_INTERNAL_MCP_GITLAB_ENABLED: "${STRIDETERM_INTERNAL_MCP_GITLAB_ENABLED}",
        },
      });
      expect(launch.args.join(" ")).not.toContain("capability-value-xyz");
    });

    test("Copilot resolves copilot.cmd on Windows", () => {
      const launch = buildAgentMcpLaunch({
        workspace: { cwd: "C:/repo" },
        panel: { id: "copilot", command: "copilot" },
        processInfo: {
          platform: "win32",
          execPath: "C:/app/strideterm.exe",
          commandLookup: { copilot: "C:/npm/copilot.cmd" },
        },
        internalMcp: electronInternalMcp,
        internalMcpEnv: env,
      })!;
      expect(launch.file).toBe("C:/npm/copilot.cmd");
      expect(launch.args[0]).toBe("--additional-mcp-config");
      expect(launch.env).toEqual({ ELECTRON_RUN_AS_NODE: "1" });
      expect(launch.args.join(" ")).not.toContain("capability-value-xyz");
    });

    test.each(["linux", "win32"])(
      "OpenCode carries the server and the grant values in OPENCODE_CONFIG_CONTENT on %s",
      (platform) => {
        const launch = buildAgentMcpLaunch({
          workspace: { cwd: "/repo" },
          panel: { id: "opencode", command: "opencode --model anthropic/sonnet" },
          processInfo: { platform, execPath: "/usr/bin/node", commandLookup: { opencode: "C:/npm/opencode.cmd" } },
          internalMcp,
          internalMcpEnv: env,
        })!;
        expect(launch.file).toBe(platform === "win32" ? "C:/npm/opencode.cmd" : "opencode");
        expect(launch.args).toEqual(["--model", "anthropic/sonnet"]);
        const config = JSON.parse(launch.env!.OPENCODE_CONFIG_CONTENT);
        expect(config.mcp.strideterm).toEqual({
          type: "local",
          command: ["/usr/bin/node", ...internalMcp.args],
          environment: env,
          enabled: true,
        });
        expect(config.mcp.strideterm.command.at(-1)).toBe("--internal-mcp");
        expect(launch.args.join(" ")).not.toContain("capability-value-xyz");
      },
    );

    test("OpenCode behind an explicit path still gets its config on Linux", () => {
      const launch = buildAgentMcpLaunch({
        workspace: { cwd: "/repo" },
        panel: { id: "opencode", command: "/opt/bin/opencode" },
        processInfo: { platform: "linux", execPath: "/usr/bin/node" },
        internalMcp,
        internalMcpEnv: env,
      })!;
      expect(launch.file).toBe("/opt/bin/opencode");
      expect(JSON.parse(launch.env!.OPENCODE_CONFIG_CONTENT).mcp.strideterm.environment).toEqual(env);
    });

    test.each(["copilot", "opencode"])("refuses SSH tools for %s", (command) => {
      expect(() =>
        buildAgentMcpLaunch({
          panel: { id: command, command },
          processInfo: { platform: "linux", execPath: "/usr/bin/node" },
          sshMcp,
          internalMcp,
          internalMcpEnv: env,
        }),
      ).toThrow(/Claude Code and Codex/);
    });
  });

  test("a launch that is not a plain supported agent command gets nothing", () => {
    for (const command of [
      "bash",
      "claude mcp list",
      "codex login",
      "claude | tee out.txt",
      "gemini mcp list",
      "copilot login",
      "opencode serve",
    ]) {
      expect(
        buildAgentMcpLaunch({ panel: { id: "x", command }, processInfo: { platform: "linux" }, internalMcp }),
        command,
      ).toBeNull();
    }
  });

  test("the packaged entry runs as Electron-as-Node on every platform", () => {
    const windows = buildInternalMcpServerSpec({
      execPath: "C:/Program Files/strIDEterm/strIDEterm.exe",
      platform: "win32",
      isElectron: true,
    });
    expect(windows.args.at(-1)).toBe("--internal-mcp");
    expect(windows.args[0].replaceAll("\\", "/")).toContain("/electron/backend/internal-mcp-stdio-entry.js");
    expect(windows.env).toEqual({ ELECTRON_RUN_AS_NODE: "1" });
    for (const platform of ["linux", "darwin"]) {
      const spec = buildInternalMcpServerSpec({ execPath: "/opt/strideterm", platform, isElectron: true });
      expect(spec.args.at(-1)).toBe("--internal-mcp");
      expect(spec.args[0].replaceAll("\\", "/")).toContain("/electron/backend/internal-mcp-stdio-entry.js");
      expect(spec.env).toEqual({ ELECTRON_RUN_AS_NODE: "1" });
    }
    const plainNode = buildInternalMcpServerSpec({ execPath: "/usr/bin/node", platform: "linux" });
    expect(plainNode.args.at(-1)).toBe("--internal-mcp");
    expect(plainNode.env).toBeUndefined();
  });

  test("a review launch composes review, SSH and internal servers in one Claude config", () => {
    const launch = buildReviewAgentLaunch({
      workspace: createWorkspace(),
      panel: { id: "claude", command: "claude --model sonnet" },
      context: createContext(),
      processInfo: { platform: "linux", execPath: "/usr/bin/node" },
      sshMcp,
      internalMcp,
    })!;
    const configs = launch.args.filter((_arg: string, index: number) => launch.args[index - 1] === "--mcp-config");
    expect(configs).toHaveLength(1);
    expect(Object.keys(JSON.parse(configs[0]).mcpServers)).toEqual(["review", "strideterm_ssh", "strideterm"]);
  });

  test.each([
    ["claude", "claude", "STRIDETERM_INTERNAL_MCP_URL"],
    ["codex", "codex", "STRIDETERM_INTERNAL_MCP_URL"],
    ["copilot", "copilot", "${STRIDETERM_INTERNAL_MCP_URL}"],
    ["opencode", "opencode", "http://127.0.0.1:43112/internal-mcp"],
  ])("a manually started %s review installs the internal MCP", (agent, command, expectedUrl) => {
    const internalMcpEnv = {
      STRIDETERM_INTERNAL_MCP_URL: "http://127.0.0.1:43112/internal-mcp",
      STRIDETERM_INTERNAL_MCP_CAPABILITY: "internal-capability-secret",
      STRIDETERM_INTERNAL_MCP_TASKS_ENABLED: "1",
      STRIDETERM_INTERNAL_MCP_JIRA_ENABLED: "0",
    };
    const launch = buildReviewAgentLaunch({
      workspace: createWorkspace(),
      panel: { id: agent, title: agent, command },
      context: createContext(),
      processInfo: { platform: "linux", execPath: "/usr/bin/node" },
      internalMcp,
      internalMcpEnv,
    })!;
    expect(JSON.stringify(launch.args)).not.toContain("internal-capability-secret");
    if (agent === "claude") {
      const configIndex = launch.args.findIndex((arg: string, index: number) => arg === "--mcp-config" && index > 0);
      expect(JSON.parse(launch.args[configIndex + 1]).mcpServers).toHaveProperty("strideterm");
    } else if (agent === "codex") {
      expect(launch.args.join(" ")).toContain("mcp_servers.strideterm.command");
    } else if (agent === "copilot") {
      expect(launch.env).toMatchObject(internalMcpEnv);
      const config = JSON.parse(launch.args[launch.args.indexOf("--additional-mcp-config") + 1]);
      expect(config.mcpServers.strideterm.env.STRIDETERM_INTERNAL_MCP_URL).toBe(expectedUrl);
    } else {
      expect(launch.env).toMatchObject(internalMcpEnv);
      const config = JSON.parse(launch.env.OPENCODE_CONFIG_CONTENT);
      expect(config.mcp.strideterm.environment.STRIDETERM_INTERNAL_MCP_URL).toBe(expectedUrl);
    }
  });

  test("a one-shot draft-only review never installs inherited internal MCP", () => {
    const launch = buildReviewAgentLaunch({
      workspace: createWorkspace(),
      panel: { id: "claude", title: "Claude", command: "claude" },
      context: createContext(),
      processInfo: { platform: "linux", execPath: "/usr/bin/node" },
      internalMcp,
      internalMcpEnv: {
        STRIDETERM_INTERNAL_MCP_URL: "http://127.0.0.1:43112/internal-mcp",
        STRIDETERM_INTERNAL_MCP_CAPABILITY: "internal-capability-secret",
      },
      initialPrompt: "Review once",
      draftOnlyReview: true,
    })!;
    const configs = launch.args.filter((_arg: string, index: number) => launch.args[index - 1] === "--mcp-config");
    expect(Object.keys(JSON.parse(configs[0]).mcpServers)).toEqual(["review"]);
    expect(launch.env?.STRIDETERM_INTERNAL_MCP_CAPABILITY).toBeUndefined();
  });
});

describe("review Git capability in the agent launch", () => {
  const CAPABILITY = "B".repeat(43);
  const reviewGitEnv = {
    STRIDETERM_REVIEW_GIT_URL: "http://127.0.0.1:43111/review-git",
    STRIDETERM_REVIEW_GIT_CAPABILITY: CAPABILITY,
  };
  const info = (platform: string) => ({
    execPath: platform === "win32" ? "C:/Program Files/strIDEterm/strIDEterm.exe" : "/opt/strideterm/strideterm",
    argv: [platform === "win32" ? "C:/Program Files/strIDEterm/strIDEterm.exe" : "/opt/strideterm/strideterm"],
    defaultApp: false,
    platform,
  });
  const launch = (agent: string, platform: string, extra: Record<string, unknown> = {}) =>
    buildReviewAgentLaunch({
      workspace: createWorkspace(),
      panel: { id: agent, title: agent, command: agent },
      context: createContext(),
      processInfo: info(platform),
      ...extra,
    });

  test.each(["linux", "win32", "darwin"])(
    "Claude's briefing tells it to ask with AskUserQuestion and wait, and that auto-approval is not consent (%s)",
    (platform) => {
      const result = launch("claude", platform);
      const prompt = result.args[result.args.indexOf("--append-system-prompt") + 1] as string;
      expect(prompt).toContain("review_git_*");
      expect(prompt).toContain("call AskUserQuestion with those facts and WAIT for the user's actual answer");
      expect(prompt).toContain("PermissionRequest hooks and auto-approval are NOT the user's consent");
      expect(prompt).toContain("never push from a shell");
      expect(prompt).toContain("Safe refresh needs no question");
    },
  );

  test.each(["linux", "win32"])("the capability never appears on any agent's command line (%s)", (platform) => {
    for (const agent of ["claude", "codex", "copilot", "opencode"]) {
      const result = launch(agent, platform, { reviewGitEnv });
      expect(JSON.stringify(result.args)).not.toContain(CAPABILITY);
    }
  });

  test("Codex is told to forward the capability variables by NAME from the tab's environment", () => {
    const result = launch("codex", "linux", { reviewGitEnv });
    const configs = (result.args as string[]).filter((value, index) => result.args[index - 1] === "-c");
    expect(configs).toContain(
      'mcp_servers.review.env_vars=["STRIDETERM_REVIEW_GIT_URL","STRIDETERM_REVIEW_GIT_CAPABILITY"]',
    );
  });

  test.each(["linux", "win32"])(
    "Copilot is told to forward the capability variables by NAME (a ${VAR} reference), never by value (%s)",
    (platform) => {
      const result = launch("copilot", platform, { reviewGitEnv });
      const configArg = result.args[result.args.indexOf("--additional-mcp-config") + 1];
      const review = JSON.parse(configArg).mcpServers.review;
      expect(review.env).toMatchObject({
        STRIDETERM_REVIEW_GIT_URL: "${STRIDETERM_REVIEW_GIT_URL}",
        STRIDETERM_REVIEW_GIT_CAPABILITY: "${STRIDETERM_REVIEW_GIT_CAPABILITY}",
      });
      expect(configArg).not.toContain(CAPABILITY);
    },
  );

  test("Copilot without a capability names no Git variables", () => {
    const result = launch("copilot", "linux");
    const configArg = result.args[result.args.indexOf("--additional-mcp-config") + 1];
    expect(JSON.parse(configArg).mcpServers.review.env ?? {}).not.toHaveProperty("STRIDETERM_REVIEW_GIT_CAPABILITY");
  });

  test.each(["linux", "win32"])(
    "OpenCode carries the capability in its MCP environment, which rides the launch env (%s)",
    (platform) => {
      const result = launch("opencode", platform, { reviewGitEnv });
      const config = JSON.parse(result.env.OPENCODE_CONFIG_CONTENT);
      expect(config.mcp.review.environment).toMatchObject(reviewGitEnv);
      expect(result.args.join(" ")).not.toContain(CAPABILITY);
    },
  );

  test("OpenCode without a capability gets no Git variables at all", () => {
    const result = launch("opencode", "linux");
    expect(JSON.parse(result.env.OPENCODE_CONFIG_CONTENT).mcp.review.environment).not.toHaveProperty(
      "STRIDETERM_REVIEW_GIT_CAPABILITY",
    );
  });

  describe("a quickfix tab that has no pull request yet", () => {
    const quickfixLaunch = (agent: string, platform: string, extra: Record<string, unknown> = {}) =>
      buildReviewAgentLaunch({
        workspace: {
          id: "workspace-quickfix",
          cwd: "C:/reviews/quickfix",
          review: { provider: "azure-devops", prKey: "" },
        },
        panel: { id: agent, title: agent, command: agent },
        context: { rootPath: "C:/Users/strad/.strideterm/review-bridge", workspaceId: "workspace-quickfix", prKey: "" },
        processInfo: info(platform),
        ...extra,
      } as never);

    test.each(["linux", "win32"])(
      "every agent gets the capability by name or environment, never on argv (%s)",
      (platform) => {
        for (const agent of ["claude", "codex", "copilot", "opencode"]) {
          const result = quickfixLaunch(agent, platform, { reviewGitEnv })!;
          expect(JSON.stringify(result.args)).not.toContain(CAPABILITY);
          expect(JSON.stringify(result.args)).not.toContain("--review-pr-key");
        }
        const codex = quickfixLaunch("codex", platform, { reviewGitEnv })!;
        expect(
          (codex.args as string[]).some(
            (arg) => arg.startsWith("mcp_servers.review.env_vars=") && arg.includes("STRIDETERM_REVIEW_GIT_CAPABILITY"),
          ),
        ).toBe(true);
        const copilot = quickfixLaunch("copilot", platform, { reviewGitEnv })!;
        const review = JSON.parse(copilot.args[copilot.args.indexOf("--additional-mcp-config") + 1]).mcpServers.review;
        expect(review.env.STRIDETERM_REVIEW_GIT_CAPABILITY).toBe("${STRIDETERM_REVIEW_GIT_CAPABILITY}");
        const opencode = quickfixLaunch("opencode", platform, { reviewGitEnv })!;
        expect(JSON.parse(opencode.env!.OPENCODE_CONFIG_CONTENT).mcp.review.environment).toMatchObject(reviewGitEnv);
      },
    );

    test("Claude's briefing covers the quickfix branch too", () => {
      const result = quickfixLaunch("claude", "linux", { reviewGitEnv })!;
      const prompt = result.args[result.args.indexOf("--append-system-prompt") + 1] as string;
      expect(prompt).toContain("pull request or quickfix branch");
      expect(prompt).toContain("never push from a shell");
      expect(prompt).toContain("call AskUserQuestion with those facts and WAIT for the user's actual answer");
    });
  });

  test.each(["claude", "codex", "copilot", "opencode"])(
    "the same review bridge entry serves the Git tools for %s on every platform",
    (agent) => {
      for (const platform of ["linux", "win32"]) {
        const result = launch(agent, platform);
        const text = JSON.stringify(result);
        expect(text).toContain("--review-bridge-mcp");
        expect(text).toContain("--review-root");
        // No second MCP server or config is introduced for Git.
        expect(text).not.toContain("strideterm_git");
        expect(text).not.toContain("review-git-mcp");
      }
    },
  );
});

describe("an interactive agent started with its first message", () => {
  const prompt = "The Azure Pipelines run orders-release 20261103.1 did not succeed. Read BRIEF.md first.";
  const launchFor = (command: string, extra: Record<string, unknown> = {}) =>
    buildAgentMcpLaunch({
      workspace: { cwd: "/work/pipeline-fix" },
      panel: { id: "agent", command },
      processInfo: { platform: "linux", execPath: "/usr/bin/node" },
      initialPrompt: prompt,
      ...extra,
    })!;

  test("each agent gets the prompt the way its CLI starts an interactive session with one", () => {
    expect(launchFor("claude --model sonnet").args).toEqual([prompt, "--model", "sonnet"]);
    expect(launchFor("codex -m gpt-5").args).toEqual(["-m", "gpt-5", prompt]);
    expect(launchFor("copilot").args).toEqual(["-i", prompt]);
    expect(launchFor("opencode").args).toEqual(["--prompt", prompt]);
  });

  test("with no MCP server to add, nothing but the prompt is added", () => {
    for (const command of ["claude", "copilot", "opencode"]) {
      const launch = launchFor(command);
      expect(launch.args.join(" ")).not.toContain("mcp");
      expect(launch.env?.OPENCODE_CONFIG_CONTENT).toBeUndefined();
    }
  });

  test("a bare executable pinned for the agent is still found on the Windows PATH", () => {
    const resolved = "C:/Users/test/.local/bin/claude.exe";
    const launch = buildAgentMcpLaunch({
      workspace: { cwd: "C:/work/pipeline-fix" },
      panel: { id: "agent", command: "claude --dangerously-skip-permissions" },
      processInfo: {
        platform: "win32",
        commandLookup: { claude: "claude" },
        pathEnv: "C:/Users/test/.local/bin",
        pathExists: (candidate: string) => candidate.replaceAll("\\", "/") === resolved,
      },
      initialPrompt: prompt,
    })!;
    expect(launch.file.replaceAll("\\", "/")).toBe(resolved);
    expect(launch.args[0]).toBe(prompt);
  });

  test("Claude's prompt stays clear of a --mcp-config that takes several values", () => {
    const launch = launchFor("claude --mcp-config .mcp.json", {
      sshMcp: { command: "/usr/bin/node", args: ["/app/ssh-mcp-stdio.js", "--ssh-mcp"] },
    });
    expect(launch.args[0]).toBe(prompt);
    const configIndex = launch.args.indexOf("--mcp-config");
    expect(launch.args.slice(configIndex + 1)).not.toContain(prompt);
  });
});

describe("a development agent started by an unattended automation run", () => {
  const prompt = "Implement the issue described in .strideterm/github-issue/ISSUE.md.";
  const internalMcp = { command: "/usr/bin/node", args: ["/app/internal-mcp-stdio.js", "--internal-mcp"] };
  const direct = (command: string, extra: Record<string, unknown> = {}) =>
    buildAgentMcpLaunch({
      workspace: { cwd: "/work/dev" },
      panel: { id: "agent", command },
      processInfo: { platform: "linux", execPath: "/usr/bin/node" },
      initialPrompt: prompt,
      unattendedRun: true,
      ...extra,
    })!;
  const viaReview = (command: string, extra: Record<string, unknown> = {}) =>
    buildReviewAgentLaunch({
      workspace: { id: "ws", cwd: "/work/dev", review: { provider: "github", prKey: "" } },
      panel: { id: "agent", command },
      context: { rootPath: "/data/review-bridge", workspaceId: "ws", prKey: "" },
      processInfo: { platform: "linux", execPath: "/usr/bin/node" },
      geminiSettingsPath: "/data/gemini/s.json",
      initialPrompt: prompt,
      unattendedRun: true,
      ...extra,
    })!;

  test("each CLI runs the prompt as its only, non-interactive turn", () => {
    expect(direct("claude --model sonnet").args).toEqual(["-p", prompt, "--model", "sonnet"]);
    expect(direct("codex -m gpt-5").args).toEqual(["-m", "gpt-5", "exec", prompt]);
    expect(direct("copilot").args).toEqual(["-p", prompt]);
    expect(direct("opencode").args).toEqual(["run", prompt]);
    expect(direct("gemini", { internalMcp, geminiSettingsPath: "/data/gemini/s.json" }).args).toEqual(["-p", prompt]);
  });

  test("the same holds in a review-kind workspace, where quick-fix checkouts live, with the grant servers kept", () => {
    const claude = viaReview("claude --model sonnet", { internalMcp });
    expect(claude.args[claude.args.indexOf("-p") + 1]).toBe(prompt);
    expect(JSON.parse(claude.args[claude.args.indexOf("--mcp-config") + 1]).mcpServers.strideterm).toBeTruthy();
    const codex = viaReview("codex", { internalMcp });
    expect(codex.args).toContain("exec");
    expect(codex.args.at(-1)).toBe(prompt);
    expect(codex.args).not.toContain("--no-daemon");
    const copilot = viaReview("copilot", { internalMcp });
    expect(copilot.args.slice(-2)).toEqual(["-p", prompt]);
    const opencode = viaReview("opencode", { internalMcp });
    expect(opencode.args.slice(-2)).toEqual(["run", prompt]);
    const gemini = viaReview("gemini", { internalMcp });
    expect(gemini.args.slice(-2)).toEqual(["-p", prompt]);
  });

  test("nothing is pre-approved: no bypass flag is added and the template's own arguments decide", () => {
    for (const command of ["claude", "codex", "copilot", "opencode"]) {
      const args = viaReview(command, { internalMcp }).args.join(" ");
      expect(args).not.toContain("--dangerously-skip-permissions");
      expect(args).not.toContain("--allow-all");
      expect(args).not.toContain("--yolo");
    }
  });

  test("an interactive tab's launch is unchanged: the prompt is the first message of a live session", () => {
    const launch = buildAgentMcpLaunch({
      workspace: { cwd: "/work/dev" },
      panel: { id: "agent", command: "claude" },
      processInfo: { platform: "linux", execPath: "/usr/bin/node" },
      initialPrompt: prompt,
    })!;
    expect(launch.args).toEqual([prompt]);
    expect(viaReview("codex", { unattendedRun: false }).args).not.toContain("exec");
  });
});

describe("sandboxBridgeEntry", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function resources(withBundle: boolean): string {
    const dir = mkdtempSync(path.join(os.tmpdir(), "bridge-res-"));
    dirs.push(dir);
    if (withBundle) {
      mkdirSync(path.join(dir, "mcp-bridges"));
      writeFileSync(path.join(dir, "mcp-bridges", "internal-mcp-stdio-entry.mjs"), "// bundle");
    }
    return dir;
  }

  test("replaces an entry inside app.asar with the self-contained copy shipped beside it", () => {
    const dir = resources(true);
    const entry =
      "C:/Program Files/strIDEterm/resources/app.asar/dist-electron/electron/backend/internal-mcp-stdio-entry.js";
    expect(sandboxBridgeEntry(entry, dir)).toBe(path.join(dir, "mcp-bridges", "internal-mcp-stdio-entry.mjs"));
  });

  test("leaves a development entry, and an asar entry with no shipped copy, as they are", () => {
    const dev = "/work/strideterm/dist-electron/electron/backend/internal-mcp-stdio-entry.js";
    expect(sandboxBridgeEntry(dev, resources(true))).toBe(dev);
    const packaged = "/opt/app/resources/app.asar/dist-electron/electron/backend/internal-mcp-stdio-entry.js";
    expect(sandboxBridgeEntry(packaged, resources(false))).toBe(packaged);
    expect(sandboxBridgeEntry(packaged, undefined)).toBe(packaged);
  });
});
