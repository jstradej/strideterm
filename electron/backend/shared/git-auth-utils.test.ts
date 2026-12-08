import { describe, expect, test, vi } from "vitest";
import {
  connectionGitAuthScopes,
  createGitConfigEnvProbe,
  encodeAuthHeader,
  fallbackGitLogin,
  gitAuthEnvironment,
  gitSupportsConfigEnv,
  parseGitVersion,
} from "./git-auth-utils.js";

describe("parseGitVersion / gitSupportsConfigEnv", () => {
  test("parses the usual `git --version` shapes", () => {
    expect(parseGitVersion("git version 2.43.0")).toEqual({ major: 2, minor: 43 });
    expect(parseGitVersion("git version 2.39.3 (Apple Git-146)")).toEqual({ major: 2, minor: 39 });
    expect(parseGitVersion("git version 2.45.1.windows.1\n")).toEqual({ major: 2, minor: 45 });
    expect(parseGitVersion("garbage")).toBeNull();
    expect(parseGitVersion("")).toBeNull();
  });

  test("2.31 is the first version with GIT_CONFIG_*", () => {
    expect(gitSupportsConfigEnv("git version 2.30.9")).toBe(false);
    expect(gitSupportsConfigEnv("git version 2.31.0")).toBe(true);
    expect(gitSupportsConfigEnv("git version 2.9.5")).toBe(false);
    expect(gitSupportsConfigEnv("git version 3.0.0")).toBe(true);
    expect(gitSupportsConfigEnv("git version 1.99.0")).toBe(false);
    expect(gitSupportsConfigEnv("unknown")).toBe(false);
  });
});

describe("createGitConfigEnvProbe", () => {
  test("reads the version once and remembers the answer", async () => {
    const read = vi.fn(async () => "git version 2.40.0");
    const probe = createGitConfigEnvProbe(read);
    expect(await probe()).toBe(true);
    expect(await probe()).toBe(true);
    expect(read).toHaveBeenCalledTimes(1);
  });

  test("a failing version read resolves false", async () => {
    const probe = createGitConfigEnvProbe(() => Promise.reject(new Error("spawn git ENOENT")));
    expect(await probe()).toBe(false);
  });
});

describe("gitAuthEnvironment with a scope URL", () => {
  test("keys the header by the URL's origin so no other host receives it", () => {
    const env = gitAuthEnvironment("me", "tok", {}, "https://me@dev.azure.com/acme/p/_git/r");
    expect(env.GIT_CONFIG_KEY_0).toBe("http.https://dev.azure.com/.extraheader");
    expect(env.GIT_CONFIG_VALUE_0).toBe(encodeAuthHeader("me", "tok"));
  });

  test("refuses a non-http(s) or unparseable scope instead of falling back to the global key", () => {
    expect(() => gitAuthEnvironment("me", "tok", {}, "file:///etc/passwd")).toThrow(/not a valid http/);
    expect(() => gitAuthEnvironment("me", "tok", {}, "not a url")).toThrow(/not a valid http/);
    expect(() => gitAuthEnvironment("me", "tok", {}, [])).toThrow(/Refusing/);
  });

  test("writes one header entry per scope", () => {
    const env = gitAuthEnvironment("me", "tok", {}, ["https://dev.azure.com", "https://acme.visualstudio.com"]);
    expect(env.GIT_CONFIG_COUNT).toBe("2");
    expect(env.GIT_CONFIG_KEY_0).toBe("http.https://dev.azure.com/.extraheader");
    expect(env.GIT_CONFIG_KEY_1).toBe("http.https://acme.visualstudio.com/.extraheader");
    expect(env.GIT_CONFIG_VALUE_1).toBe(encodeAuthHeader("me", "tok"));
  });
});

describe("connectionGitAuthScopes", () => {
  test.each([
    [{ orgUrl: "https://dev.azure.com/Acme/" }, ["https://dev.azure.com", "https://acme.visualstudio.com"]],
    [{ orgUrl: "https://acme.visualstudio.com" }, ["https://acme.visualstudio.com", "https://dev.azure.com"]],
    [{ orgUrl: "https://tfs.corp.example/tfs/Collection" }, ["https://tfs.corp.example"]],
    [{ orgUrl: "http://tfs.corp.example:8080/tfs" }, ["http://tfs.corp.example:8080"]],
    [{ hostUrl: "https://ghe.corp.example" }, ["https://ghe.corp.example"]],
    [{}, ["https://github.com"]],
    [{ orgUrl: "https://dev.azure.com/evil.example%23" }, ["https://dev.azure.com"]],
    [{ orgUrl: "file:///etc" }, []],
    [{ orgUrl: "not a url" }, []],
  ])("%j -> %j", (connection, expected) => {
    expect(connectionGitAuthScopes(connection)).toEqual(expected);
  });
});

describe("connectionGitAuthScopes for GitLab", () => {
  test.each([
    [{ provider: "gitlab", hostUrl: "https://gitlab.com" }, ["https://gitlab.com"]],
    [{ provider: "gitlab", hostUrl: "https://git.corp.example/gitlab/" }, ["https://git.corp.example"]],
    [{ provider: "gitlab", hostUrl: "http://localhost:8080" }, ["http://localhost:8080"]],
    // A GitLab connection never gets github.com (or any other) default scope.
    [{ provider: "gitlab" }, []],
    [{ provider: "gitlab", hostUrl: "" }, []],
    [{ provider: "gitlab", hostUrl: "not a url" }, []],
    [{ provider: "gitlab", hostUrl: "file:///etc" }, []],
    [{ provider: "gitlab", hostUrl: "https://user:pw@git.corp.example" }, []],
    // An orgUrl on a GitLab connection is not a GitLab host and must not widen the scope.
    [
      { provider: "gitlab", hostUrl: "https://gitlab.com", orgUrl: "https://dev.azure.com/acme" },
      ["https://gitlab.com"],
    ],
  ])("%j -> %j", (connection, expected) => {
    expect(connectionGitAuthScopes(connection)).toEqual(expected);
  });

  test("the provider can be passed explicitly (the manager's own label) and wins over the connection field", () => {
    expect(connectionGitAuthScopes({ hostUrl: "https://git.corp.example" }, "gitlab")).toEqual([
      "https://git.corp.example",
    ]);
    expect(connectionGitAuthScopes({ hostUrl: "https://ghe.corp.example", provider: "gitlab" }, "github")).toEqual([
      "https://ghe.corp.example",
    ]);
  });

  test("the other providers are unchanged when they pass their own provider label", () => {
    expect(connectionGitAuthScopes({}, "github")).toEqual(["https://github.com"]);
    expect(connectionGitAuthScopes({ orgUrl: "https://dev.azure.com/Acme/" }, "azure-devops")).toEqual([
      "https://dev.azure.com",
      "https://acme.visualstudio.com",
    ]);
  });
});

describe("fallbackGitLogin", () => {
  test("oauth2 for GitLab, x-access-token for everything else", () => {
    expect(fallbackGitLogin("gitlab")).toBe("oauth2");
    expect(fallbackGitLogin("github")).toBe("x-access-token");
    expect(fallbackGitLogin()).toBe("x-access-token");
  });
});

describe("gitAuthEnvironment", () => {
  test("adds the three GIT_CONFIG_* variables to a copy of the base env", () => {
    const base = { PATH: "/bin" };
    const env = gitAuthEnvironment("me", "tok", base);
    expect(env).toEqual({
      PATH: "/bin",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.extraheader",
      GIT_CONFIG_VALUE_0: encodeAuthHeader("me", "tok"),
    });
    expect(base).toEqual({ PATH: "/bin" });
  });

  test("appends after an existing GIT_CONFIG_COUNT", () => {
    const env = gitAuthEnvironment("me", "tok", {
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: "a.b",
      GIT_CONFIG_VALUE_0: "1",
      GIT_CONFIG_KEY_1: "c.d",
      GIT_CONFIG_VALUE_1: "2",
    });
    expect(env.GIT_CONFIG_COUNT).toBe("3");
    expect(env.GIT_CONFIG_KEY_0).toBe("a.b");
    expect(env.GIT_CONFIG_KEY_1).toBe("c.d");
    expect(env.GIT_CONFIG_KEY_2).toBe("http.extraheader");
    expect(env.GIT_CONFIG_VALUE_2).toBe(encodeAuthHeader("me", "tok"));
  });

  test("a malformed GIT_CONFIG_COUNT is treated as absent", () => {
    expect(gitAuthEnvironment("me", "tok", { GIT_CONFIG_COUNT: "lots" }).GIT_CONFIG_COUNT).toBe("1");
  });
});
