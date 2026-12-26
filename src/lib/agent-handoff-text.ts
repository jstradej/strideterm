import { AGENT_HANDOFF_NO_SUMMARY, type AgentHandoffOutcome } from "../../electron/shared/agent-handoff.js";
import { PROVIDER_CHOICES } from "./agent-providers.js";

export function agentName(provider: string | undefined): string {
  return PROVIDER_CHOICES.find((choice) => choice.id === provider)?.name || provider || "The agent";
}

/** Title and body of the Notification Center entry of a finished handoff. */
export function describeAgentHandoff(outcome: AgentHandoffOutcome): { title: string; body: string } {
  const agent = agentName(outcome.targetProvider);
  const title =
    outcome.target === "new-tab"
      ? `Handed over to ${agent}`
      : outcome.target === "open-tab"
        ? `Handoff message is waiting in the ${agent} tab`
        : "Handoff files saved";
  const lines = [
    outcome.target === "new-tab"
      ? `${agent} was started in a new tab on the handoff files.`
      : outcome.target === "open-tab"
        ? "The message waits in that tab's input line. Press Enter there to send it."
        : "The files are ready. Give them to any agent when you want to continue.",
    `The files are in ${outcome.directory}, in the folder of the tab you handed over.`,
  ];
  if (outcome.noSummary) {
    lines.push(`There is no summary from the agent. ${AGENT_HANDOFF_NO_SUMMARY[outcome.noSummary]}`);
  } else if (outcome.summary) {
    lines.push("The agent wrote its summary to HANDOFF.md.");
  }
  return { title, body: lines.join("\n") };
}
