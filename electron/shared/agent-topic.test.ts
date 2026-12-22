import { describe, expect, it } from "vitest";
import { agentTabTitle, joinTabTitle, parseAgentTopic, type AgentTopic } from "./agent-topic.js";

const codex = { codexPanel: true };
const text = (title: string, context?: Parameters<typeof parseAgentTopic>[1]) =>
  parseAgentTopic(title, context)?.text ?? null;

describe("parseAgentTopic", () => {
  it("reads Claude Code titles", () => {
    for (const glyph of ["◐", "◑", "✳"]) {
      expect(parseAgentTopic(`${glyph} Věty o dnešním dni`)).toEqual({ agent: "claude", text: "Věty o dnešním dni" });
    }
    for (const title of ["claude", "✳ Claude Code", "◐ Claude Code", "", "* Věty"]) {
      expect(parseAgentTopic(title)).toBeNull();
    }
  });

  it("reads Codex titles with a spinner or an approval marker", () => {
    expect(parseAgentTopic("⠼ Popiš pečení chleba | empty")).toEqual({
      agent: "codex",
      text: "Popiš pečení chleba",
      project: "empty",
    });
    expect(text("⠏ Napiš jednu větu o tom, jak se peče chleba. B... | empty")).toBe(
      "Napiš jednu větu o tom, jak se peče chleba. B...",
    );
    for (const marker of ["[ . ]", "[ ! ]"]) {
      expect(text(`${marker} Action Required | Požádej o schválení zápisu | empty`, codex)).toBe(
        "Požádej o schválení zápisu",
      );
      expect(text(`${marker} Action Required | empty`, codex)).toBeNull();
    }
    for (const title of ["empty", "⠋ empty", "⠋ 0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b | empty"]) {
      expect(text(title, codex)).toBeNull();
    }
  });

  it("accepts an idle Codex title only from a Codex tab or after Codex was seen in that project", () => {
    const idle = "Popiš pečení chleba | empty";
    expect(text(idle)).toBeNull();
    expect(text(idle, codex)).toBe("Popiš pečení chleba");
    const previous: AgentTopic = { agent: "codex", text: "x", project: "empty" };
    expect(text(idle, { previous })).toBe("Popiš pečení chleba");
    expect(text("~/work | zsh", { previous })).toBeNull();
    expect(text("a | b | empty", codex)).toBe("a | b");
  });

  it("reads OpenCode titles and ignores shells", () => {
    expect(parseAgentTopic("OC | Oprava loginu")).toEqual({ agent: "opencode", text: "Oprava loginu" });
    for (const title of ["OpenCode", "jstr@mac:~/work", "C:\\Program Files\\PowerShell\\7\\pwsh.exe", "~/work | zsh"]) {
      expect(parseAgentTopic(title)).toBeNull();
    }
  });

  it("strips invisible characters and limits the length by code points", () => {
    expect(text("✳ Op\u202eravá\u200b  \u0001loginu ")).toBe("Opravá loginu");
    expect(text(`✳ ${"😀".repeat(50)}`)).toBe("😀".repeat(50));
    expect(text(`✳ ${"😀".repeat(51)}`)).toBe(`${"😀".repeat(49)}…`);
  });

  it("does not take the app name of a customised Codex title for the topic", () => {
    expect(parseAgentTopic("codex | Popiš pečení chleba", { codexPanel: true })).toBeNull();
  });
});

describe("agentTabTitle", () => {
  const templates = [
    { title: "🤖 Claude Code", command: "claude" },
    { title: "🧠 My Codex", command: "codex --full-auto" },
    { title: "💻 Shell", command: "" },
  ];
  const claude: AgentTopic = { agent: "claude", text: "Oprava loginu" };
  const show = (title: string, topic: AgentTopic = claude) => {
    const parts = agentTabTitle(title, topic, templates);
    return parts && joinTabTitle(parts);
  };

  it("keeps a name the user chose and appends the topic", () => {
    expect(agentTabTitle("Backend", claude, templates)).toEqual({ primary: "Backend", suffix: "Oprava loginu" });
    expect(show("oprava LOGINU")).toBeNull();
  });

  it("puts the topic first on a default name, keeping the icon", () => {
    expect(show("🤖 Claude Code")).toBe("🤖 Oprava loginu (Claude Code)");
    expect(show("claude code")).toBe("Oprava loginu (claude code)");
    expect(show("🧠 My Codex", { agent: "codex", text: "T" })).toBe("🧠 T (My Codex)");
    expect(show("Codex CLI", { agent: "codex", text: "T" })).toBe("T (Codex CLI)");
  });

  it("names the running agent when the default name belongs to something else", () => {
    expect(show("💻 Shell")).toBe("💻 Oprava loginu (Claude Code)");
    expect(show("Shell 3")).toBe("Oprava loginu (Claude Code)");
    expect(show("Shell scripts")).toBe("Shell scripts (Oprava loginu)");
    expect(show("🤖 Claude Code", { agent: "opencode", text: "T" })).toBe("🤖 T (OpenCode)");
  });

  it("is null without a topic", () => {
    expect(agentTabTitle("Backend", undefined, templates)).toBeNull();
  });
});
