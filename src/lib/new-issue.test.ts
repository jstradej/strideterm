import { describe, expect, it } from "vitest";
import { issueTitleFromQuery, mayHaveBeenCreated } from "./new-issue.js";

describe("issueTitleFromQuery", () => {
  it("uses the search text as the title of a new issue", () => {
    expect(issueTitleFromQuery("  Login fails on Safari ")).toBe("Login fails on Safari");
    expect(issueTitleFromQuery("crash in src/app.ts after #12 merge")).toBe("crash in src/app.ts after #12 merge");
    expect(issueTitleFromQuery("500")).toBe("");
  });

  it.each([
    "#12",
    "12",
    "owner/repo#12",
    "group/sub/project#4",
    "group/project!7",
    "repo#3",
    "https://github.com/o/r/issues/1",
    "gitlab.example.test/group/project/-/issues/4",
    "",
  ])("leaves the title empty for the reference %j", (query) => {
    expect(issueTitleFromQuery(query)).toBe("");
  });
});

describe("mayHaveBeenCreated", () => {
  const transport = (kind: string, statusCode: number) =>
    Object.assign(new Error("Cannot reach the desktop right now."), { isRemoteTransport: true, kind, statusCode });

  it("is true when the answer was lost on the way or the server says the provider may have accepted it", () => {
    expect(mayHaveBeenCreated(transport("network", 0))).toBe(true);
    expect(mayHaveBeenCreated(transport("http", 504))).toBe(true);
    expect(mayHaveBeenCreated(new Error("GitLab may have accepted the issue creation. Reload."))).toBe(true);
  });

  it("is false for a refusal", () => {
    expect(mayHaveBeenCreated(transport("http", 403))).toBe(false);
    expect(mayHaveBeenCreated(transport("http", 500))).toBe(false);
    expect(mayHaveBeenCreated(new Error("Gitea request failed (422): nope"))).toBe(false);
  });
});
