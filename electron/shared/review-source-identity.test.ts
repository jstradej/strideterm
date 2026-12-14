import { randomUUID } from "node:crypto";
import { describe, expect, test } from "vitest";
import {
  carryOverPrePrBaseline,
  carryOverSourceBaseline,
  fullSourceRef,
  isFullSha,
  isIsolatedReviewCheckoutPath,
  isManagedReviewBranch,
  managedReviewBranchAlias,
  normalizeRemoteIdentity,
  prePrGrantHolds,
  prePrSourceIdentityKey,
  reviewSourceIdentityKey,
  sameRemote,
  sanitizePathSegment,
  sourceBranchName,
} from "./review-source-identity.js";

const SHA = "a".repeat(40);

const review = (overrides: Record<string, unknown> = {}) => ({
  provider: "github",
  connectionId: "conn-1",
  prKey: "conn-1:acme/repo:7",
  pullRequest: { sourceRefName: "refs/heads/feature/login", targetRefName: "refs/heads/main" },
  sourceRepository: {
    id: "100",
    name: "repo",
    fullName: "acme/repo",
    remoteUrl: "https://github.com/acme/repo.git",
    sameAsTarget: true,
    canPush: null,
  },
  ...overrides,
});

describe("refs and shas", () => {
  test("a source ref is always the full refs/heads name; the branch name is the short one", () => {
    expect(fullSourceRef("feature/login")).toBe("refs/heads/feature/login");
    expect(fullSourceRef("refs/heads/feature/login")).toBe("refs/heads/feature/login");
    expect(fullSourceRef("")).toBe("");
    expect(sourceBranchName("refs/heads/feature/login")).toBe("feature/login");
    expect(sourceBranchName("feature/login")).toBe("feature/login");
  });

  test("only a full lowercase hex object name is a sha", () => {
    expect(isFullSha(SHA)).toBe(true);
    expect(isFullSha("b".repeat(64))).toBe(true);
    for (const bad of ["", "abc123", "A".repeat(40), "g".repeat(40), SHA + "0", null, undefined, 42]) {
      expect(isFullSha(bad)).toBe(false);
    }
  });

  test("the managed alias is pr-<id>-<sanitized source>", () => {
    expect(managedReviewBranchAlias(7, "refs/heads/feature/login")).toBe("pr-7-feature-login");
    expect(managedReviewBranchAlias("123", "refs/heads/a b:c")).toBe("pr-123-a-b-c");
    expect(sanitizePathSegment("  ")).toBe("unknown");
  });

  test("the managed alias and the isolated <alias>-review-<uuid> checkout are the PR's branch", () => {
    const ref = "refs/heads/feature";
    const alias = managedReviewBranchAlias(7, ref);
    expect(isManagedReviewBranch(alias, 7, ref)).toBe(true);
    expect(isManagedReviewBranch(`${alias}-review-${randomUUID()}`, 7, ref)).toBe(true);
  });

  test("GitLab recognizes its existing and isolated MR checkouts", () => {
    const ref = "feature/login";
    const gitlabBranch = "mr-7-feature-login";
    const uuid = randomUUID();
    expect(managedReviewBranchAlias(7, ref, "gitlab")).toBe(gitlabBranch);
    expect(isManagedReviewBranch(gitlabBranch, 7, ref, "gitlab")).toBe(true);
    expect(isManagedReviewBranch(`${gitlabBranch}-review-${uuid}`, 7, ref, "gitlab")).toBe(true);
    expect(isManagedReviewBranch(gitlabBranch, 7, ref, "github")).toBe(false);
    expect(isIsolatedReviewCheckoutPath(`/repos/gitlab/reviews/mr-42-7-review-${uuid}`)).toBe(true);
  });

  test("anything else is not the PR's managed branch", () => {
    const ref = "refs/heads/feature";
    const alias = managedReviewBranchAlias(7, ref);
    const uuid = randomUUID();
    for (const branch of [
      `${alias}-review-foo`,
      `${alias}-review-${uuid.toUpperCase()}`,
      `${alias}-review-${uuid}-x`,
      `${alias}-review-`,
      `${managedReviewBranchAlias(8, ref)}-review-${uuid}`,
      `${managedReviewBranchAlias(7, "refs/heads/other")}-review-${uuid}`,
      "develop",
      "",
    ]) {
      expect(isManagedReviewBranch(branch, 7, ref), branch).toBe(false);
    }
    expect(isManagedReviewBranch("pr-77-feature", 7, ref)).toBe(false);
    expect(isManagedReviewBranch("pr-7-feature", 77, ref)).toBe(false);
    expect(isManagedReviewBranch(`pr-77-feature-review-${uuid}`, 7, ref)).toBe(false);
  });
});

describe("normalizeRemoteIdentity", () => {
  test.each([
    ["https://github.com/acme/repo.git", "github.com/acme/repo"],
    ["https://GitHub.com/Acme/Repo", "github.com/acme/repo"],
    ["https://x-access-token:secret@github.com:443/acme/repo.git/", "github.com/acme/repo"],
    ["git@github.com:acme/repo.git", "github.com/acme/repo"],
    ["ssh://git@github.com/acme/repo.git", "github.com/acme/repo"],
    ["https://acme@dev.azure.com/acme/Platform/_git/web-app", "dev.azure.com/acme/platform/_git/web-app"],
    ["git@ssh.dev.azure.com:v3/acme/Platform/web-app", "dev.azure.com/acme/platform/_git/web-app"],
  ])("%s → %s", (input, expected) => {
    expect(normalizeRemoteIdentity(input)).toBe(expected);
  });

  test("scp-style, ssh and https spellings of one repository are the same remote", () => {
    const spellings = [
      "https://github.com/acme/repo.git",
      "git@github.com:acme/repo",
      "ssh://git@github.com/acme/repo.git",
      "https://token@github.com/acme/repo/",
    ];
    for (const a of spellings) for (const b of spellings) expect(sameRemote(a, b)).toBe(true);
  });

  test("a fork, a different host or an empty value is never the same remote", () => {
    expect(sameRemote("https://github.com/acme/repo", "https://github.com/someone/repo")).toBe(false);
    expect(sameRemote("https://github.com/acme/repo", "https://gitlab.com/acme/repo")).toBe(false);
    expect(sameRemote("", "")).toBe(false);
    expect(sameRemote("https://github.com/acme/repo", "")).toBe(false);
  });

  test("a local path (a local remote) compares by its normalized form", () => {
    expect(sameRemote("C:/work/remote.git", "C:\\work\\remote.git")).toBe(true);
    expect(sameRemote("/srv/git/repo.git/", "/srv/git/repo")).toBe(true);
    expect(sameRemote("/srv/git/repo.git", "/srv/git/other.git")).toBe(false);
  });
});

describe("normalizeRemoteIdentity for GitLab", () => {
  test("without known hosts HTTPS and SSH spellings of a gitlab.com project fold onto one identity", () => {
    const spellings = [
      "https://gitlab.com/group/sub/project.git",
      "git@gitlab.com:group/sub/project.git",
      "ssh://git@gitlab.com:22/group/sub/project",
      "https://oauth2:secret@gitlab.com/Group/Sub/Project/",
    ];
    for (const a of spellings) for (const b of spellings) expect(sameRemote(a, b)).toBe(true);
    expect(normalizeRemoteIdentity(spellings[0])).toBe("gitlab.com/group/sub/project");
  });

  test("github.com and gitlab.com are never the same remote, with or without known hosts", () => {
    expect(sameRemote("https://github.com/acme/repo", "https://gitlab.com/acme/repo")).toBe(false);
    const gitlabHosts = [{ hostUrl: "https://gitlab.com" }];
    expect(sameRemote("https://github.com/acme/repo", "https://gitlab.com/acme/repo", { gitlabHosts })).toBe(false);
    expect(sameRemote("git@github.com:acme/repo", "git@gitlab.com:acme/repo", { gitlabHosts })).toBe(false);
  });

  test("a relative-URL prefix exists only in the HTTPS remote; the known host list folds it away", () => {
    const gitlabHosts = [{ hostUrl: "https://git.corp.example/gitlab" }];
    const https = "https://git.corp.example/gitlab/group/project.git";
    const ssh = "git@git.corp.example:group/project.git";
    expect(sameRemote(https, ssh)).toBe(false); // the pure function alone cannot know the prefix
    expect(sameRemote(https, ssh, { gitlabHosts })).toBe(true);
    expect(normalizeRemoteIdentity(https, { gitlabHosts })).toBe("git.corp.example/group/project");
    expect(sameRemote(https, "https://git.corp.example/gitlab/group/other.git", { gitlabHosts })).toBe(false);
  });

  test("SSH may go to another host and port (sshHost); it still names the same project", () => {
    const gitlabHosts = [{ hostUrl: "https://gitlab.corp.example", sshHost: "ssh.corp.example:2222" }];
    const web = "https://gitlab.corp.example/group/sub/project.git";
    expect(sameRemote(web, "ssh://git@ssh.corp.example:2222/group/sub/project.git", { gitlabHosts })).toBe(true);
    expect(sameRemote(web, "git@ssh.corp.example:group/sub/project", { gitlabHosts })).toBe(true);
  });

  test("a remote on a host no known connection owns is left to the generic host/path form", () => {
    const gitlabHosts = [{ hostUrl: "https://git.corp.example/gitlab" }];
    expect(normalizeRemoteIdentity("https://github.com/acme/repo.git", { gitlabHosts })).toBe("github.com/acme/repo");
    expect(normalizeRemoteIdentity("https://other.example/gitlab/g/p.git", { gitlabHosts })).toBe(
      "other.example/gitlab/g/p",
    );
  });

  test("a remote outside the instance's prefix is not folded onto it", () => {
    const gitlabHosts = [{ hostUrl: "https://git.corp.example/gitlab" }];
    expect(normalizeRemoteIdentity("https://git.corp.example/other/g/p.git", { gitlabHosts })).toBe(
      "git.corp.example/other/g/p",
    );
  });

  test("an invalid known host is ignored, not trusted", () => {
    const gitlabHosts = [{ hostUrl: "data:text/html,x" }, { hostUrl: "" }];
    expect(normalizeRemoteIdentity("git@gitlab.com:g/p.git", { gitlabHosts })).toBe("gitlab.com/g/p");
  });

  test("Azure and GitHub identities are unchanged by the known host list", () => {
    const gitlabHosts = [{ hostUrl: "https://gitlab.com" }];
    for (const remote of [
      "git@ssh.dev.azure.com:v3/acme/Platform/web-app",
      "https://x-access-token:secret@github.com:443/acme/repo.git/",
      "/srv/git/repo.git/",
    ]) {
      expect(normalizeRemoteIdentity(remote, { gitlabHosts })).toBe(normalizeRemoteIdentity(remote));
    }
  });
});

describe("source identity and the baseline bound to it", () => {
  test("the key names provider, connection, PR, FULL source ref and the SOURCE repository", () => {
    expect(reviewSourceIdentityKey(review())).toBe("github|conn-1|conn-1:acme/repo:7|refs/heads/feature/login|id:100");
  });

  test("a short and a full spelling of one source ref are one identity", () => {
    expect(reviewSourceIdentityKey(review({ pullRequest: { sourceRefName: "feature/login" } }))).toBe(
      reviewSourceIdentityKey(review()),
    );
  });

  test("any unknown part leaves no identity at all — an unbound baseline is no baseline", () => {
    expect(reviewSourceIdentityKey(null)).toBe("");
    expect(reviewSourceIdentityKey(review({ sourceRepository: null }))).toBe("");
    expect(reviewSourceIdentityKey(review({ pullRequest: { sourceRefName: "" } }))).toBe("");
    expect(reviewSourceIdentityKey(review({ connectionId: "" }))).toBe("");
    expect(reviewSourceIdentityKey(review({ prKey: "" }))).toBe("");
  });

  test("the repository is identified by id when known, else by remote, else by name", () => {
    const base = { name: "repo", sameAsTarget: true, canPush: null };
    expect(
      reviewSourceIdentityKey(
        review({ sourceRepository: { ...base, id: "", fullName: "a/b", remoteUrl: "git@h.io:a/b.git" } }),
      ),
    ).toContain("url:h.io/a/b");
    expect(
      reviewSourceIdentityKey(review({ sourceRepository: { ...base, id: "", fullName: "A/B", remoteUrl: "" } })),
    ).toContain("name:a/b");
  });

  describe("carryOverSourceBaseline", () => {
    const previous = () => ({ ...review(), sourceBaselineSha: SHA });

    test("survives a rebuild while the source identity is the same", () => {
      expect(carryOverSourceBaseline(previous(), review())).toBe(SHA);
    });

    test("survives a TARGET change: the target is not part of the identity", () => {
      const retargeted = review({
        pullRequest: { sourceRefName: "refs/heads/feature/login", targetRefName: "refs/heads/release" },
      });
      expect(carryOverSourceBaseline(previous(), retargeted)).toBe(SHA);
    });

    test.each([
      ["another source branch", review({ pullRequest: { sourceRefName: "refs/heads/other" } })],
      [
        "another source repository",
        review({ sourceRepository: { ...review().sourceRepository, id: "200", fullName: "fork/repo" } }),
      ],
      ["another pull request", review({ prKey: "conn-1:acme/repo:8" })],
      ["another connection", review({ connectionId: "conn-2" })],
      ["another provider", review({ provider: "azure-devops" })],
      ["an unknown source repository", review({ sourceRepository: null })],
    ])("is cleared by %s", (_label, next) => {
      expect(carryOverSourceBaseline(previous(), next)).toBe("");
    });

    test("nothing is invented: no previous baseline, a malformed one, or no previous identity yields none", () => {
      expect(carryOverSourceBaseline(review(), review())).toBe("");
      expect(carryOverSourceBaseline({ ...review(), sourceBaselineSha: "not-a-sha" }, review())).toBe("");
      expect(carryOverSourceBaseline({ ...review({ sourceRepository: null }), sourceBaselineSha: SHA }, review())).toBe(
        "",
      );
      expect(carryOverSourceBaseline(null, review())).toBe("");
    });
  });
});

describe("the identity of a quickfix branch without a pull request", () => {
  const quickfixWorkspace = (
    quickfix: Record<string, unknown> = {},
    reviewOverrides: Record<string, unknown> = {},
  ) => ({
    review: { provider: "azure-devops", prKey: "", connectionId: "conn-1", ...reviewOverrides },
    quickfix: {
      connectionId: "conn-1",
      repositoryId: "Repo-1",
      remoteUrl: "https://dev.azure.com/acme/Platform/_git/web-app",
      branchName: "fix/login",
      ...quickfix,
    },
  });
  const pullRequest = (overrides: Record<string, unknown> = {}) => ({
    provider: "azure-devops",
    prKey: "conn-1:repo-1:9",
    connectionId: "conn-1",
    repository: { id: "repo-1", remoteUrl: "https://dev.azure.com/acme/Platform/_git/web-app.git" },
    pullRequest: { sourceRefName: "refs/heads/fix/login" },
    sourceRepository: null,
    ...overrides,
  });

  test("binds provider, connection, repository and the full source ref, with a prefix no PR identity has", () => {
    const key = prePrSourceIdentityKey(quickfixWorkspace());
    expect(key).toBe(
      "prepr|azure-devops|conn-1|refs/heads/fix/login|id:repo-1|url:dev.azure.com/acme/platform/_git/web-app",
    );
    expect(reviewSourceIdentityKey(review()).startsWith("prepr|")).toBe(false);
  });

  test.each([
    ["no recorded branch", quickfixWorkspace({ branchName: "" })],
    ["no connection", quickfixWorkspace({ connectionId: "" })],
    ["a connection the review does not have", quickfixWorkspace({ connectionId: "conn-2" })],
    ["no clone URL", quickfixWorkspace({ remoteUrl: "" })],
    ["a pull request already", quickfixWorkspace({}, { prKey: "conn-1:repo-1:9" })],
    ["no quickfix", { review: { provider: "azure-devops", prKey: "", connectionId: "conn-1" }, quickfix: null }],
  ])("is empty for %s", (_label, workspace) => {
    expect(prePrSourceIdentityKey(workspace)).toBe("");
  });

  test("a grant holds for the same quickfix and for the PR created from exactly it, and for nothing else", () => {
    const key = prePrSourceIdentityKey(quickfixWorkspace());
    expect(prePrGrantHolds(key, quickfixWorkspace())).toBe(true);
    expect(prePrGrantHolds(key, quickfixWorkspace({ branchName: "other" }))).toBe(false);
    expect(
      prePrGrantHolds(key, quickfixWorkspace({ remoteUrl: "https://dev.azure.com/acme/Platform/_git/other" })),
    ).toBe(false);
    expect(prePrGrantHolds(key, { review: pullRequest(), quickfix: null })).toBe(true);
    expect(prePrGrantHolds(key, { review: pullRequest({ connectionId: "conn-2" }), quickfix: null })).toBe(false);
    expect(
      prePrGrantHolds(key, {
        review: pullRequest({ pullRequest: { sourceRefName: "refs/heads/elsewhere" } }),
        quickfix: null,
      }),
    ).toBe(false);
    expect(
      prePrGrantHolds(key, {
        review: pullRequest({
          repository: { id: "repo-2", remoteUrl: "https://dev.azure.com/acme/Platform/_git/web-app" },
        }),
        quickfix: null,
      }),
    ).toBe(false);
    // A fork is never the same repository, whatever its URL says.
    expect(
      prePrGrantHolds(key, {
        review: pullRequest({
          sourceRepository: { sameAsTarget: false, remoteUrl: "https://dev.azure.com/acme/Platform/_git/web-app" },
        }),
        quickfix: null,
      }),
    ).toBe(false);
    expect(prePrGrantHolds("github|conn-1|k|refs/heads/x|id:1", quickfixWorkspace())).toBe(false);
    expect(prePrGrantHolds("", quickfixWorkspace())).toBe(false);
  });

  describe("carryOverPrePrBaseline", () => {
    const withBaseline = (overrides: Record<string, unknown> = {}) =>
      quickfixWorkspace({ sourceBaselineSha: SHA, ...overrides });

    test("keeps the baseline for a PR with the same connection, repository and source ref", () => {
      expect(carryOverPrePrBaseline(withBaseline(), pullRequest())).toBe(SHA);
    });

    test.each([
      ["another source ref", pullRequest({ pullRequest: { sourceRefName: "refs/heads/elsewhere" } })],
      ["another connection", pullRequest({ connectionId: "conn-2" })],
      [
        "another repository",
        pullRequest({ repository: { id: "repo-2", remoteUrl: "https://dev.azure.com/acme/Platform/_git/web-app" } }),
      ],
      [
        "a fork",
        pullRequest({ sourceRepository: { sameAsTarget: false, remoteUrl: "https://example.invalid/fork.git" } }),
      ],
      ["no PR key", pullRequest({ prKey: "" })],
    ])("drops it for %s", (_label, next) => {
      expect(carryOverPrePrBaseline(withBaseline(), next)).toBe("");
    });

    test("nothing is invented: no baseline, a malformed one, or no identity yields none", () => {
      expect(carryOverPrePrBaseline(quickfixWorkspace(), pullRequest())).toBe("");
      expect(carryOverPrePrBaseline(withBaseline({ sourceBaselineSha: "not-a-sha" }), pullRequest())).toBe("");
      expect(carryOverPrePrBaseline(withBaseline({ branchName: "" }), pullRequest())).toBe("");
      expect(carryOverPrePrBaseline(null, pullRequest())).toBe("");
    });
  });
});
