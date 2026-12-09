import { describe, expect, test } from "vitest";
import {
  describeGitHubFailure,
  formatClock,
  formatWait,
  parseGitHubFailure,
  readableGitHubFailure,
} from "./github-failure.js";

const NOW = Date.parse("2026-12-09T17:46:00.000Z");
const wrapped = (message: string, status = 403) => `GitHub request failed (${status}): ${message}`;

describe("parseGitHubFailure", () => {
  test("reads status, limit kind and the reset time of a secondary limit", () => {
    expect(
      parseGitHubFailure(wrapped("Rate limited (secondary limit). Retry after 2026-12-09T17:49:55.249Z.")),
    ).toMatchObject({
      rateLimited: true,
      limit: "secondary",
      status: 403,
      retryAt: Date.parse("2026-12-09T17:49:55.249Z"),
    });
  });

  test("a primary limit and an older message without the kind", () => {
    expect(
      parseGitHubFailure(wrapped("Rate limited (primary limit). Retry after 2026-12-09T18:00:00.000Z.")),
    ).toMatchObject({
      limit: "primary",
    });
    expect(parseGitHubFailure(wrapped("Rate limited. Retry after 2026-12-09T18:00:00.000Z."))).toMatchObject({
      rateLimited: true,
      limit: null,
    });
  });

  test("a 429 is a rate limit even without the word, and a missing time is null", () => {
    expect(parseGitHubFailure(wrapped("Slow down.", 429))).toMatchObject({ rateLimited: true, retryAt: null });
    expect(parseGitHubFailure("Rate limited.")).toMatchObject({ rateLimited: true, retryAt: null, status: null });
  });

  test("unwraps an IPC rejection", () => {
    expect(
      parseGitHubFailure(
        new Error("Error invoking remote method 'x': Error: " + wrapped("The token could not be authenticated.", 401)),
      ),
    ).toMatchObject({ rateLimited: false, status: 401, reason: "The token could not be authenticated." });
  });
});

describe("describeGitHubFailure", () => {
  const limited = (at: string) => wrapped(`Rate limited (secondary limit). Retry after ${at}.`);

  test("future time: local clock time and a relative time, never the ISO string", () => {
    const view = describeGitHubFailure(limited("2026-12-09T17:49:55.249Z"), { subject: "mygh", now: NOW });
    expect(view.rateLimited).toBe(true);
    expect(view.retrying).toBe(false);
    expect(view.message).toBe(
      `GitHub is temporarily limiting requests for mygh. Try again after ${formatClock(Date.parse("2026-12-09T17:49:55.249Z"))}.`,
    );
    expect(view.message).not.toContain("2026-12-09T");
    expect(view.detail).toContain("HTTP 403");
    expect(view.detail).toContain("secondary rate limit");
    expect(view.detail).toContain("2026-12-09T17:49:55.249Z");
  });

  test("primary limit is named in the details", () => {
    expect(
      describeGitHubFailure(wrapped("Rate limited (primary limit). Retry after 2026-12-09T18:46:00.000Z."), {
        now: NOW,
      }),
    ).toMatchObject({
      message: expect.stringContaining("Try again after"),
      detail: expect.stringContaining("primary rate limit"),
    });
  });

  test("no retry time: tells the user to wait and try again", () => {
    const view = describeGitHubFailure(wrapped("Rate limited."), { subject: "mygh", now: NOW });
    expect(view.message).toBe("GitHub is temporarily limiting requests for mygh. Wait a minute and try again.");
    expect(view.retrying).toBe(false);
  });

  test("a time in the past: the user can try again now", () => {
    const view = describeGitHubFailure(limited("2026-12-09T17:40:00.000Z"), { now: NOW });
    expect(view).toMatchObject({ retrying: false, message: "GitHub was limiting requests. You can try again now." });
  });

  test("autoRetry (polling panes only) promises the retry with a countdown", () => {
    const at = "2026-12-09T17:49:55.249Z";
    expect(describeGitHubFailure(limited(at), { now: NOW, autoRetry: true }).message).toBe(
      `GitHub is temporarily limiting requests. strIDEterm will try again at ${formatClock(Date.parse(at))} (in 4 min).`,
    );
    expect(describeGitHubFailure(wrapped("Rate limited."), { now: NOW, autoRetry: true }).message).toContain(
      "will try again shortly",
    );
    expect(describeGitHubFailure(limited("2026-12-09T17:40:00.000Z"), { now: NOW, autoRetry: true })).toMatchObject({
      retrying: true,
      message: "GitHub was limiting requests. Retrying…",
    });
  });

  test("other failures are unwrapped and keep the status in the details", () => {
    expect(describeGitHubFailure(wrapped("GitHub refused access for this token."), { now: NOW })).toEqual({
      message: "GitHub refused access for this token.",
      retrying: false,
      rateLimited: false,
      detail: "HTTP 403 · GitHub refused access for this token.",
    });
  });

  test("readableGitHubFailure only touches GitHub wording, never another provider's", () => {
    expect(readableGitHubFailure("Jira rate limit reached. Retry after 3 seconds.")).toBe(
      "Jira rate limit reached. Retry after 3 seconds.",
    );
    expect(readableGitHubFailure(limited("2026-12-09T17:49:00.000Z"))).toContain("limiting requests");
  });
});

test("formatWait rounds up and switches units", () => {
  expect(formatWait(500)).toBe("1 s");
  expect(formatWait(45_000)).toBe("45 s");
  expect(formatWait(61_000)).toBe("2 min");
  expect(formatWait(180_000)).toBe("3 min");
  expect(formatWait(65 * 60_000)).toBe("1 h 5 min");
});
