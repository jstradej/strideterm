import { describe, expect, it } from "vitest";
import { sameProviderRepository } from "./jira-repo-identity.js";

describe("provider repository remote identity", () => {
  it("does not throw on a malformed percent escape in a remote", () => {
    expect(() =>
      sameProviderRepository("gitlab", "https://gitlab.example.com/grp/%zz.git", "https://gitlab.example.com/grp/app"),
    ).not.toThrow();
  });
  it("accepts matching GitHub HTTPS and SSH clone URLs", () => {
    expect(sameProviderRepository("github", "https://github.com/acme/app.git", "git@github.com:acme/app.git")).toBe(
      true,
    );
    expect(sameProviderRepository("github", "https://github.com/acme/app", "git@github.com:other/app.git")).toBe(false);
  });
  it("accepts matching Azure DevOps HTTPS and SSH clone URLs", () => {
    expect(
      sameProviderRepository(
        "azure",
        "https://dev.azure.com/acme/platform/_git/app",
        "git@ssh.dev.azure.com:v3/acme/platform/app",
      ),
    ).toBe(true);
    expect(
      sameProviderRepository(
        "azure",
        "https://acme.visualstudio.com/platform/_git/app",
        "git@ssh.dev.azure.com:v3/acme/platform/app",
      ),
    ).toBe(true);
    expect(
      sameProviderRepository(
        "azure",
        "https://dev.azure.com/acme/platform/_git/app",
        "https://dev.azure.com/other/platform/_git/app",
      ),
    ).toBe(false);
  });
});

describe("GitLab repository remote identity", () => {
  it("matches HTTPS and SSH forms of a nested-group project, ignoring .git and host case", () => {
    expect(
      sameProviderRepository(
        "gitlab",
        "https://GitLab.Example.com/group/sub/project.git",
        "git@gitlab.example.com:group/sub/project.git",
      ),
    ).toBe(true);
    expect(
      sameProviderRepository(
        "gitlab",
        "https://gitlab.example.com/group/sub/project",
        "ssh://git@gitlab.example.com:2222/group/sub/project.git",
      ),
    ).toBe(true);
  });

  it("is case-sensitive on the path and refuses another host, another project or a top-level path", () => {
    const base = "https://gitlab.example.com/group/project";
    expect(sameProviderRepository("gitlab", base, "https://gitlab.example.com/Group/project")).toBe(false);
    expect(sameProviderRepository("gitlab", base, "https://other.example.com/group/project")).toBe(false);
    expect(sameProviderRepository("gitlab", base, "https://gitlab.example.com/group/other")).toBe(false);
    expect(
      sameProviderRepository("gitlab", "https://gitlab.example.com/project", "git@gitlab.example.com:project"),
    ).toBe(false);
  });

  it("does not drop a group literally named v3 or _git (unlike Azure's path cleaning)", () => {
    expect(
      sameProviderRepository("gitlab", "https://gitlab.example.com/v3/app", "https://gitlab.example.com/app"),
    ).toBe(false);
  });

  it("strips a relative-URL prefix from the HTTPS remote only and maps a distinct SSH host", () => {
    const options = { host: "example.com", pathPrefix: "/gitlab", sshHost: "git.example.com" };
    expect(
      sameProviderRepository(
        "gitlab",
        "https://example.com/gitlab/group/project.git",
        "git@git.example.com:group/project.git",
        options,
      ),
    ).toBe(true);
    expect(
      sameProviderRepository(
        "gitlab",
        "https://example.com/gitlab/group/project.git",
        "git@example.com:group/project.git",
      ),
    ).toBe(false);
  });
});
