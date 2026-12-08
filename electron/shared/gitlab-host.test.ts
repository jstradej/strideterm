import { describe, expect, test } from "vitest";
import { gitlabTokenPage, parseGitLabHostUrl } from "./gitlab-host.js";

describe("parseGitLabHostUrl", () => {
  test.each([
    ["https://gitlab.com", "https://gitlab.com", ""],
    ["  https://gitlab.com/  ", "https://gitlab.com", ""],
    ["https://GitLab.Example.com:8443///", "https://gitlab.example.com:8443", ""],
    ["https://host.example/gitlab/", "https://host.example/gitlab", "/gitlab"],
    ["http://localhost:8080", "http://localhost:8080", ""],
  ])("%s -> %s", (input, hostUrl, pathPrefix) => {
    const parts = parseGitLabHostUrl(input)!;
    expect(parts.hostUrl).toBe(hostUrl);
    expect(parts.pathPrefix).toBe(pathPrefix);
    expect(parts.apiBaseUrl).toBe(`${hostUrl}/api/v4`);
    expect(hostUrl.startsWith(parts.origin)).toBe(true);
  });

  test.each([
    "",
    "   ",
    "gitlab.com",
    "ftp://gitlab.com",
    "file:///etc/passwd",
    "data:text/html,x",
    "https://gitlab.com?x=1",
    "https://gitlab.com/#frag",
    "https://user:pass@gitlab.com",
    "https://token@gitlab.com",
    undefined,
    null,
    42,
  ])("refuses %j", (input) => {
    expect(parseGitLabHostUrl(input)).toBeNull();
  });
});

describe("gitlabTokenPage", () => {
  test("points at the personal access token settings of the connection's own host", () => {
    expect(gitlabTokenPage("https://gitlab.com")).toBe("https://gitlab.com/-/user_settings/personal_access_tokens");
    expect(gitlabTokenPage("https://git.corp.example/gitlab/")).toBe(
      "https://git.corp.example/gitlab/-/user_settings/personal_access_tokens",
    );
  });
  test("an unusable host URL has no page, never a guessed host", () => {
    expect(gitlabTokenPage("data:text/html,x")).toBeUndefined();
    expect(gitlabTokenPage("")).toBeUndefined();
  });
});
