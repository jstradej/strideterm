/** Wording shared by the GitHub panes, so the same situation reads the same in Actions, Run workflow and Checks. */

/** A confirmation that could not be re-verified when the user pressed Confirm. Nothing was sent. */
export function staleConfirmationText(subject: string): string {
  return `Nothing was sent to GitHub: the ${subject} changed or could not be verified again. Refresh it and review it again before confirming.`;
}

/** The job log hit the download limit; only the last part was received. */
export const cappedLogText =
  "The log is larger than the download limit, so only the last part is shown. Open the full log on GitHub.";

/** The job log was cut to its end. */
export const truncatedLogText = "Showing the end of the job log.";

/** `timed_out` -> `Timed out`: a readable label for a raw GitHub run, job or step state. */
export function gitHubStateLabel(state: string): string {
  const words = state.replace(/_/g, " ").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : state;
}
