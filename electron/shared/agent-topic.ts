// The topic an agent CLI announces in the terminal window title (OSC 0/2), and how it is shown in a tab's name.
// Shared by the runtime, which parses and gates it, and the renderer. The stored panel.title never changes.

import { parseAgentCommand } from "./agent-ssh.js";
import { PROVIDER_CHOICES } from "./agent-provider-catalog.js";

export type TopicAgent = "claude" | "codex" | "opencode";

export interface AgentTopic {
  agent: TopicAgent;
  text: string;
  /** Codex only: last title segment, recognises its idle titles. */
  project?: string;
}

export interface TabTitleParts {
  primary: string;
  suffix: string;
}

const AGENT_LABELS: Record<TopicAgent, string> = { claude: "Claude Code", codex: "Codex", opencode: "OpenCode" };
const TOPIC_MAX_CODE_POINTS = 50;

// The title is program output that ends up in notifications: no controls, zero-width or bidi overrides.
const INVISIBLE_RE =
  /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\ufeff]/gu;
const CLAUDE_RE = /^[✳◐◑] (.+)$/u;
const CODEX_MARKER_RE = /^(?:\[ [.!] \] Action Required \| |[\u2800-\u28ff] )/u;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const ICON_RE = /^[^\p{L}\p{N}]+/u;

function topic(agent: TopicAgent, raw: string, project?: string): AgentTopic | null {
  const points = Array.from(raw);
  const text =
    points.length > TOPIC_MAX_CODE_POINTS
      ? `${points
          .slice(0, TOPIC_MAX_CODE_POINTS - 1)
          .join("")
          .trimEnd()}…`
      : raw;
  return { agent, text, ...(project !== undefined && { project }) };
}

/** null means "no topic", which also clears an earlier one: that is how /clear, exit and a returning shell look. */
export function parseAgentTopic(
  rawTitle: string,
  context: { previous?: AgentTopic; codexPanel?: boolean } = {},
): AgentTopic | null {
  const title = rawTitle
    .replace(/[\t\n\v\f\r]/gu, " ")
    .replace(INVISIBLE_RE, "")
    .replace(/\s+/gu, " ")
    .trim();

  const claude = CLAUDE_RE.exec(title);
  if (claude) return claude[1].toLowerCase() === "claude code" ? null : topic("claude", claude[1]);

  if (title.startsWith("OC | ")) return topic("opencode", title.slice("OC | ".length));

  const marker = CODEX_MARKER_RE.exec(title)?.[0] ?? "";
  const rest = title.slice(marker.length);
  const split = rest.lastIndexOf(" | ");
  if (split <= 0) return null;
  const text = rest.slice(0, split);
  const project = rest.slice(split + 3);
  // An idle Codex title is just "a | b", as many shells write too.
  const knownCodex = context.previous?.agent === "codex" && context.previous.project === project;
  if (!marker && !context.codexPanel && !knownCodex) return null;
  // "codex": the app name, first in a title the user configured in Codex.
  return UUID_RE.test(text) || text.toLowerCase() === "codex" ? null : topic("codex", text, project);
}

/** How a tab is called while its agent has a topic; null when the stored name should be shown as it is. */
export function agentTabTitle(
  title: string,
  agentTopic: AgentTopic | undefined,
  templates: ReadonlyArray<{ title?: string; command?: string }>,
): TabTitleParts | null {
  if (!agentTopic) return null;
  const icon = ICON_RE.exec(title)?.[0] ?? "";
  const name = title.slice(icon.length).trim();
  // "Shell 3" is what the app calls a quick-added tab, not a name somebody chose.
  const key = name.toLowerCase().replace(/^shell \d+$/u, "shell");
  const matches = (candidate: string) => candidate.replace(ICON_RE, "").trim().toLowerCase() === key;

  const isDefault =
    templates.some((template) => matches(template.title || "")) ||
    [...PROVIDER_CHOICES.map((choice) => choice.name), "Codex", "Shell"].some(matches);
  if (!isDefault) {
    return key === agentTopic.text.toLowerCase() ? null : { primary: title, suffix: agentTopic.text };
  }

  const ownAgentNames = [
    AGENT_LABELS[agentTopic.agent],
    PROVIDER_CHOICES.find((choice) => choice.id === agentTopic.agent)?.name ?? "",
    ...templates
      .filter((template) => parseAgentCommand(template.command)?.provider === agentTopic.agent)
      .map((template) => template.title || ""),
  ];
  return {
    primary: `${icon}${agentTopic.text}`,
    suffix: ownAgentNames.some(matches) ? name : AGENT_LABELS[agentTopic.agent],
  };
}

export function joinTabTitle(parts: TabTitleParts): string {
  return `${parts.primary} (${parts.suffix})`;
}
