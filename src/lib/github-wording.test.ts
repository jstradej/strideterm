import { expect, test } from "vitest";
import { gitHubStateLabel, staleConfirmationText } from "./github-wording.js";

test("raw GitHub states become readable labels", () => {
  expect(gitHubStateLabel("timed_out")).toBe("Timed out");
  expect(gitHubStateLabel("action_required")).toBe("Action required");
  expect(gitHubStateLabel("startup_failure")).toBe("Startup failure");
  expect(gitHubStateLabel("in_progress")).toBe("In progress");
  expect(gitHubStateLabel("success")).toBe("Success");
  expect(gitHubStateLabel("")).toBe("");
});

test("the stale confirmation text says nothing was sent and what to do", () => {
  expect(staleConfirmationText("run")).toContain("Nothing was sent to GitHub");
  expect(staleConfirmationText("run")).toContain("review it again");
});
