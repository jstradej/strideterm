import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadGitLabFixture } from "../../test/helpers/provider-fetch-stub.js";
import {
  GITLAB_REVIEW_COLOR,
  GITLAB_REVIEW_ICON,
  buildMergeRequestWebUrl,
  buildRepositoryRemoteUrl,
  compareGitLabVersions,
  createConnectionSnapshot,
  createPullRequestKey,
  deriveApiBaseUrl,
  deriveCapabilities,
  getDefaultReviewRoot,
  gitlabAttentionLabel,
  gitlabVersionAtLeast,
  gitlabVersionFeatures,
  inferAttentionReason,
  isSupportedGitLabVersion,
  normalizeConnectionInput,
  normalizeJobState,
  normalizeMergeReadiness,
  normalizePipelineState,
  normalizeReviewRoot,
  parseGitLabPrKey,
  parseGitLabRemote,
  parseGitLabVersion,
  selectAutoMergeParam,
  selectCancelAutoMerge,
  stripTerminalControl,
} from "./gitlab-utils.js";

describe("review root and branding", () => {
  const saved = process.env.STRIDETERM_DATA_DIR;
  afterEach(() => {
    if (saved === undefined) delete process.env.STRIDETERM_DATA_DIR;
    else process.env.STRIDETERM_DATA_DIR = saved;
  });

  it("defaults to <data dir>/gitlab-mr, resolved lazily", () => {
    delete process.env.STRIDETERM_DATA_DIR;
    expect(getDefaultReviewRoot()).toBe(path.join(os.homedir(), ".strideterm", "gitlab-mr"));
    process.env.STRIDETERM_DATA_DIR = path.join(os.tmpdir(), "dev-data");
    expect(getDefaultReviewRoot()).toBe(path.join(path.resolve(os.tmpdir(), "dev-data"), "gitlab-mr"));
  });

  it("normalizeReviewRoot falls back to the default and trims a trailing slash", () => {
    process.env.STRIDETERM_DATA_DIR = path.join(os.tmpdir(), "d");
    expect(normalizeReviewRoot("")).toBe(getDefaultReviewRoot());
    expect(normalizeReviewRoot("/x/y/")).toBe("/x/y");
  });

  it("takes icon and colour from the registry", () => {
    expect(GITLAB_REVIEW_ICON).toBe("GL");
    expect(GITLAB_REVIEW_COLOR).toBe("#FC6D26");
  });
});

describe("prKey", () => {
  it("round-trips and takes the last two parts", () => {
    expect(createPullRequestKey("c-1", 3, 12)).toBe("c-1:3:12");
    expect(parseGitLabPrKey("c-1:3:12")).toEqual({ connectionId: "c-1", projectId: 3, iid: 12 });
    expect(parseGitLabPrKey("a:b:3:12")).toEqual({ connectionId: "a:b", projectId: 3, iid: 12 });
  });

  it.each(["", "c:3", "c:x:12", "c:3:0", "c:0:1", "c:3:-1", ":3:12", "c:3:1.5", "c:group/proj:12"])(
    "rejects %j",
    (key) => {
      expect(parseGitLabPrKey(key)).toBeNull();
    },
  );
  it("rejects non-strings", () => {
    expect(parseGitLabPrKey(undefined)).toBeNull();
    expect(parseGitLabPrKey(12)).toBeNull();
  });
});

describe("deriveApiBaseUrl", () => {
  it.each([
    [undefined, "https://gitlab.com/api/v4"],
    ["", "https://gitlab.com/api/v4"],
    ["https://gitlab.example.com", "https://gitlab.example.com/api/v4"],
    ["https://gitlab.example.com/", "https://gitlab.example.com/api/v4"],
    ["https://host.example/gitlab/", "https://host.example/gitlab/api/v4"],
    ["http://localhost:8080", "http://localhost:8080/api/v4"],
  ])("%j -> %s", (input, expected) => {
    expect(deriveApiBaseUrl(input)).toBe(expected);
  });

  it("throws instead of falling back to gitlab.com for a host it cannot parse", () => {
    expect(() => deriveApiBaseUrl("not a url")).toThrow(/not a valid GitLab host URL/);
    expect(() => deriveApiBaseUrl("https://u:p@gitlab.example.com")).toThrow(/not a valid/);
    expect(() => deriveApiBaseUrl("ftp://host")).toThrow(/not a valid GitLab host URL/);
  });
});

describe("normalizeConnectionInput", () => {
  it("cuts an MR URL to the host and makes the project path a filter", () => {
    const out = normalizeConnectionInput({
      hostUrl: "https://gitlab.example.com/group/sub/project/-/merge_requests/12",
    });
    expect(out).toMatchObject({
      hostUrl: "https://gitlab.example.com",
      apiBaseUrl: "https://gitlab.example.com/api/v4",
      projectFilters: ["group/sub/project"],
    });
  });

  it("handles a group URL, a project URL on gitlab.com, a .git URL and merges with existing filters without duplicates", () => {
    expect(
      normalizeConnectionInput({ hostUrl: "https://gitlab.example.com/groups/g/-/issues" }).projectFilters,
    ).toEqual(["g"]);
    expect(normalizeConnectionInput({ hostUrl: "https://gitlab.com/group/project" })).toMatchObject({
      hostUrl: "https://gitlab.com",
      projectFilters: ["group/project"],
    });
    expect(normalizeConnectionInput({ hostUrl: "https://git.corp.example/g/p.git" })).toMatchObject({
      hostUrl: "https://git.corp.example",
      projectFilters: ["g/p"],
    });
    expect(
      normalizeConnectionInput({
        hostUrl: "https://gitlab.com/g/p/-/merge_requests/1",
        projectFilters: [" g/p ", "x/y/"],
      }).projectFilters,
    ).toEqual(["g/p", "x/y"]);
  });

  it("keeps a relative-URL prefix when the URL has no /-/ marker, and ignores a client-supplied apiBaseUrl", () => {
    const out = normalizeConnectionInput({
      hostUrl: "https://host.example/gitlab/",
      apiBaseUrl: "https://evil.example/api/v4",
    });
    expect(out.hostUrl).toBe("https://host.example/gitlab");
    expect(out.apiBaseUrl).toBe("https://host.example/gitlab/api/v4");
    expect(out.projectFilters).toEqual([]);
  });

  it("defaults the host, drops query/credentials, trims the login and normalizes sshHost", () => {
    const out = normalizeConnectionInput({ currentUserLogin: " me ", sshHost: " ssh://altssh.example.com " });
    expect(out).toMatchObject({ hostUrl: "https://gitlab.com", currentUserLogin: "me", sshHost: "altssh.example.com" });
    expect(normalizeConnectionInput({ hostUrl: "https://u:p@h.example/?q=1#x" }).hostUrl).toBe("https://h.example");
    expect("sshHost" in normalizeConnectionInput({ sshHost: "  " })).toBe(false);
  });
});

describe("parseGitLabRemote", () => {
  const conn = { hostUrl: "https://gitlab.example.com" };

  it.each([
    [
      "https://gitlab.example.com/group/project.git",
      { host: "gitlab.example.com", path: "group/project", protocol: "https" },
    ],
    [
      "https://gitlab.example.com/group/project",
      { host: "gitlab.example.com", path: "group/project", protocol: "https" },
    ],
    [
      "https://gitlab.example.com/group/project/",
      { host: "gitlab.example.com", path: "group/project", protocol: "https" },
    ],
    ["https://gitlab.example.com/a/b/c/d.git", { host: "gitlab.example.com", path: "a/b/c/d", protocol: "https" }],
    [
      "https://gitlab.example.com/my.group/pro.ject.git",
      { host: "gitlab.example.com", path: "my.group/pro.ject", protocol: "https" },
    ],
    [
      "https://oauth2:glpat-xyz@gitlab.example.com/g/p.git",
      { host: "gitlab.example.com", path: "g/p", protocol: "https" },
    ],
    [
      "git@gitlab.example.com:group/sub/project.git",
      { host: "gitlab.example.com", path: "group/sub/project", protocol: "ssh" },
    ],
    ["gitlab.example.com:group/project", { host: "gitlab.example.com", path: "group/project", protocol: "ssh" }],
    [
      "ssh://git@gitlab.example.com:2222/group/project.git",
      { host: "gitlab.example.com", path: "group/project", protocol: "ssh", port: 2222 },
    ],
    [
      "ssh://git@gitlab.example.com/group/sub/p.git",
      { host: "gitlab.example.com", path: "group/sub/p", protocol: "ssh" },
    ],
  ])("parses %s", (remote, expected) => {
    expect(parseGitLabRemote(remote, conn)).toEqual(expected);
  });

  it("never returns credentials from the URL", () => {
    const parsed = parseGitLabRemote("https://oauth2:glpat-xyz@gitlab.example.com/g/p.git", conn);
    expect(JSON.stringify(parsed)).not.toContain("glpat");
  });

  it("requires and strips the relative-URL prefix on HTTPS, but not on SSH", () => {
    const rel = { hostUrl: "https://host.example/gitlab" };
    expect(parseGitLabRemote("https://host.example/gitlab/group/project.git", rel)).toMatchObject({
      path: "group/project",
    });
    expect(parseGitLabRemote("https://host.example/group/project.git", rel)).toBeNull();
    expect(parseGitLabRemote("git@host.example:group/project.git", rel)).toMatchObject({
      path: "group/project",
      protocol: "ssh",
    });
  });

  it("matches the connection host (and port for HTTPS) and the optional sshHost", () => {
    expect(parseGitLabRemote("https://other.example/g/p.git", conn)).toBeNull();
    expect(parseGitLabRemote("git@other.example:g/p.git", conn)).toBeNull();
    expect(parseGitLabRemote("https://GitLab.Example.com/g/p.git", conn)).toMatchObject({ host: "gitlab.example.com" });
    expect(parseGitLabRemote("https://gitlab.example.com:8443/g/p.git", conn)).toBeNull();
    const ssh = { hostUrl: "https://gitlab.example.com", sshHost: "altssh.example.com" };
    expect(parseGitLabRemote("git@altssh.example.com:g/p.git", ssh)).toMatchObject({ path: "g/p" });
    expect(parseGitLabRemote("git@gitlab.example.com:g/p.git", ssh)).toMatchObject({ path: "g/p" });
    expect(parseGitLabRemote("https://altssh.example.com/g/p.git", ssh)).toBeNull();
    expect(parseGitLabRemote("git@gitlab.example.com:g/p.git", "https://gitlab.example.com")).toMatchObject({
      path: "g/p",
    });
  });

  it("without a connection it parses any host", () => {
    expect(parseGitLabRemote("git@any.example:g/p.git")).toEqual({ host: "any.example", path: "g/p", protocol: "ssh" });
  });

  it.each([
    "",
    "   ",
    "not a remote",
    "https://gitlab.example.com/onlygroup",
    "https://gitlab.example.com/",
    "C:\\repos\\x",
    "C:/repos/x",
    "file:///tmp/x.git",
    "ftp://gitlab.example.com/g/p.git",
    "git@gitlab.example.com:onlyone",
  ])("returns null for %j", (remote) => {
    expect(parseGitLabRemote(remote, conn)).toBeNull();
  });
});

describe("urls", () => {
  it("buildRepositoryRemoteUrl prefers http_url_to_repo, then web_url, then host + path", () => {
    const project = loadGitLabFixture<{ http_url_to_repo: string }>("project");
    expect(buildRepositoryRemoteUrl(project)).toBe("https://gitlab.example.com/group/sub/project.git");
    expect(buildRepositoryRemoteUrl({ web_url: "https://h.example/g/p/" })).toBe("https://h.example/g/p.git");
    expect(buildRepositoryRemoteUrl({ path_with_namespace: "g/p" }, "https://h.example/gitlab/")).toBe(
      "https://h.example/gitlab/g/p.git",
    );
    expect(buildRepositoryRemoteUrl({})).toBe("");
  });

  it("buildMergeRequestWebUrl keeps the prefix and encodes odd path characters", () => {
    expect(buildMergeRequestWebUrl("https://gitlab.com/", "group/sub/project", 12)).toBe(
      "https://gitlab.com/group/sub/project/-/merge_requests/12",
    );
    expect(buildMergeRequestWebUrl("https://h.example/gitlab", "/g/p q/", 1)).toBe(
      "https://h.example/gitlab/g/p%20q/-/merge_requests/1",
    );
  });
});

describe("normalizeMergeReadiness", () => {
  const statuses = loadGitLabFixture<string[]>("detailed-merge-statuses");

  it("handles EVERY documented detailed_merge_status without falling into unknown", () => {
    for (const status of statuses) {
      const readiness = normalizeMergeReadiness(status);
      expect(readiness.state, status).not.toBe("unknown");
      if (readiness.state === "blocked" || readiness.state === "pending") expect(readiness.reason, status).toBeTruthy();
    }
  });

  it("classifies ready / pending / blocked", () => {
    expect(normalizeMergeReadiness("mergeable")).toEqual({ state: "ready" });
    for (const s of ["checking", "unchecked", "preparing", "approvals_syncing", "ci_still_running"]) {
      expect(normalizeMergeReadiness(s).state).toBe("pending");
    }
    for (const s of statuses.filter(
      (v) =>
        v !== "mergeable" &&
        !["checking", "unchecked", "preparing", "approvals_syncing", "ci_still_running"].includes(v),
    )) {
      expect(normalizeMergeReadiness(s).state, s).toBe("blocked");
    }
    expect(normalizeMergeReadiness("conflict").reason).toMatch(/conflict/i);
  });

  it("is case-insensitive, and unknown / missing values are unknown, never ready", () => {
    expect(normalizeMergeReadiness(" MERGEABLE ").state).toBe("ready");
    expect(normalizeMergeReadiness("something_new")).toEqual({
      state: "unknown",
      reason: 'Unrecognised merge status "something_new"',
    });
    expect(normalizeMergeReadiness(undefined).state).toBe("unknown");
    expect(normalizeMergeReadiness(null).state).toBe("unknown");
  });

  it("uses merge_status only when the detailed status is absent", () => {
    expect(normalizeMergeReadiness(undefined, "can_be_merged").state).toBe("ready");
    expect(normalizeMergeReadiness(undefined, "cannot_be_merged").state).toBe("blocked");
    expect(normalizeMergeReadiness(undefined, "checking").state).toBe("pending");
    expect(normalizeMergeReadiness("conflict", "can_be_merged").state).toBe("blocked");
  });
});

describe("pipeline and job state", () => {
  it.each([
    ["success", "success"],
    ["success_with_warnings", "success"],
    ["failed", "failure"],
    ["running", "pending"],
    ["pending", "pending"],
    ["created", "pending"],
    ["waiting_for_resource", "pending"],
    ["waiting_for_callback", "pending"],
    ["preparing", "pending"],
    ["scheduled", "pending"],
    ["canceling", "pending"],
    ["manual", "unknown"],
    ["canceled", "unknown"],
    ["skipped", "unknown"],
    ["brand_new_status", "unknown"],
    ["", "unknown"],
  ])("%j -> %s and the raw value is kept", (raw, state) => {
    expect(normalizePipelineState(raw)).toMatchObject({ state, rawStatus: raw });
  });

  it("flags manual / canceled / skipped / allowed failure as separate, never as failure", () => {
    expect(normalizePipelineState("manual").separate).toBe("manual");
    expect(normalizePipelineState("canceled").separate).toBe("canceled");
    expect(normalizePipelineState("skipped").separate).toBe("skipped");
    expect(normalizeJobState("failed", true)).toEqual({
      state: "unknown",
      rawStatus: "failed",
      separate: "allowed-failure",
    });
    expect(normalizeJobState("failed", false).state).toBe("failure");
    expect(normalizeJobState("success", true).state).toBe("success");
  });

  it("covers every status in the fixtures", () => {
    const jobs = loadGitLabFixture<Array<{ status: string; allow_failure: boolean }>>("pipeline-jobs");
    for (const job of jobs) expect(normalizeJobState(job.status, job.allow_failure).rawStatus).toBe(job.status);
  });
});

describe("attention", () => {
  it("covers the reasons of plan §5.6", () => {
    expect(inferAttentionReason({ role: "reviewer", myReviewState: "unreviewed" })).toBe("needs-review");
    expect(inferAttentionReason({ role: "reviewer", myReviewState: "re_requested" })).toBe("needs-review");
    expect(inferAttentionReason({ role: "reviewer", myReviewState: "unreviewed", iApproved: true })).toBe("");
    expect(inferAttentionReason({ role: "reviewer", myReviewState: "reviewed" })).toBe("");
    expect(inferAttentionReason({ role: "author", changesRequested: true })).toBe("changes-requested");
    expect(inferAttentionReason({ role: "author", newRepliesToMe: 2 })).toBe("replies-to-me");
    expect(inferAttentionReason({ role: "reviewer", newRepliesToMe: 1 })).toBe("replies-to-me");
    expect(inferAttentionReason({ role: "observer", newRepliesToMe: 1 })).toBe("replies-to-me");
    expect(inferAttentionReason({ role: "author", headPipelineStatus: "failed" })).toBe("pipeline-failed");
    expect(inferAttentionReason({ role: "author", detailedMergeStatus: "conflict" })).toBe("conflict");
    expect(inferAttentionReason({ role: "author", hasConflicts: true })).toBe("conflict");
    expect(inferAttentionReason({ role: "author", detailedMergeStatus: "mergeable" })).toBe("ready-to-merge");
  });

  it("only the author is told about pipeline, conflicts and merge readiness; priority is stable", () => {
    expect(
      inferAttentionReason({ role: "reviewer", headPipelineStatus: "failed", detailedMergeStatus: "mergeable" }),
    ).toBe("");
    expect(inferAttentionReason({ role: "observer", myReviewState: "unreviewed" })).toBe("");
    expect(
      inferAttentionReason({ role: "author", changesRequested: true, newRepliesToMe: 1, headPipelineStatus: "failed" }),
    ).toBe("changes-requested");
    expect(
      inferAttentionReason({ role: "author", detailedMergeStatus: "conflict", headPipelineStatus: "failed" }),
    ).toBe("conflict");
    expect(inferAttentionReason({ role: "author" })).toBe("");
  });

  it("has a label for every kind", () => {
    expect(gitlabAttentionLabel("needs-review")).toBeTruthy();
    expect(gitlabAttentionLabel("")).toBe("");
  });
});

describe("versions and capabilities", () => {
  it("parses versions with suffixes and rejects junk", () => {
    expect(parseGitLabVersion("17.11.2-ee")).toEqual([17, 11, 2]);
    expect(parseGitLabVersion("v19.5")).toEqual([19, 5, 0]);
    expect(parseGitLabVersion("18.0.0-pre")).toEqual([18, 0, 0]);
    for (const junk of ["", "abc", "17", "17.x", undefined, null, "1.2.3.4"])
      expect(parseGitLabVersion(junk)).toBeNull();
  });

  it("compares numerically (17.9 < 17.11)", () => {
    expect(compareGitLabVersions("17.9.0", "17.11.0")).toBeLessThan(0);
    expect(compareGitLabVersions("18.0", "17.11.9")).toBeGreaterThan(0);
    expect(compareGitLabVersions("17.11.0-ee", "17.11")).toBe(0);
    expect(compareGitLabVersions("x", "17.11")).toBeNull();
  });

  it("picks the auto-merge parameter: auto_merge from 17.11, legacy before and when unknown", () => {
    expect(selectAutoMergeParam("17.10.9")).toBe("merge_when_pipeline_succeeds");
    expect(selectAutoMergeParam("17.11.0")).toBe("auto_merge");
    expect(selectAutoMergeParam("19.2.1-ee")).toBe("auto_merge");
    expect(selectAutoMergeParam(undefined)).toBe("merge_when_pipeline_succeeds");
    expect(selectAutoMergeParam("garbage")).toBe("merge_when_pipeline_succeeds");
  });

  it("picks the cancel endpoint: cancel_auto_merge from 19.5, legacy before and when unknown", () => {
    expect(selectCancelAutoMerge("19.4.9")).toBe("legacy");
    expect(selectCancelAutoMerge("19.5.0")).toBe("cancel_auto_merge");
    expect(selectCancelAutoMerge("20.0")).toBe("cancel_auto_merge");
    expect(selectCancelAutoMerge("")).toBe("legacy");
  });

  it("version-gated features take the conservative answer on an unknown version", () => {
    expect(gitlabVersionFeatures("19.6.9")).toEqual({ bulkPublishIds: false });
    expect(gitlabVersionFeatures("19.7.1")).toEqual({ bulkPublishIds: true });
    expect(gitlabVersionFeatures(undefined)).toEqual({ bulkPublishIds: false });
    expect(gitlabVersionAtLeast("17.0", "17.0")).toBe(true);
  });

  it("the minimum is 17.0; an unreadable version is not refused", () => {
    expect(isSupportedGitLabVersion("16.11.0")).toBe(false);
    expect(isSupportedGitLabVersion("17.0.0")).toBe(true);
    expect(isSupportedGitLabVersion(undefined)).toBe(true);
  });

  it("derives capabilities from version, plan and the approval_state probe", () => {
    expect(deriveCapabilities({ version: "19.5.0", plan: "ultimate", approvalState: "yes" })).toEqual({
      requestChanges: "yes",
      autoMergeParam: "auto_merge",
      cancelAutoMerge: "cancel_auto_merge",
      approvalState: "yes",
    });
    expect(deriveCapabilities({ version: "17.0.0", plan: "free", approvalState: "no" })).toEqual({
      requestChanges: "no",
      autoMergeParam: "merge_when_pipeline_succeeds",
      cancelAutoMerge: "legacy",
      approvalState: "no",
    });
    expect(deriveCapabilities({})).toEqual({
      requestChanges: "unknown",
      autoMergeParam: "merge_when_pipeline_succeeds",
      cancelAutoMerge: "legacy",
      approvalState: "unknown",
    });
    expect(deriveCapabilities({ approvalState: "yes" }).requestChanges).toBe("yes");
  });
});

describe("createConnectionSnapshot", () => {
  it("fills defaults, always re-derives apiBaseUrl and exposes token metadata only as tokenInfo", () => {
    const snapshot = createConnectionSnapshot(
      {
        id: "c1",
        label: "",
        hostUrl: "https://host.example/gitlab/",
        apiBaseUrl: "https://evil.example/api/v4",
        tokenRef: "cred:c1",
        token: { scopes: ["api"], expiresAt: null, granular: false, checkedAt: "2026-12-01T00:00:00Z" },
      },
      { status: "ok", lastError: "" },
    );
    expect(snapshot).toMatchObject({
      id: "c1",
      label: "c1",
      hostUrl: "https://host.example/gitlab",
      apiBaseUrl: "https://host.example/gitlab/api/v4",
      profileId: "default",
      pollSeconds: 120,
      enabled: true,
      status: "ok",
      projectFilters: [],
      tokenInfo: { scopes: ["api"] },
    });
    expect("token" in snapshot).toBe(false);
  });

  it("survives a stored host that no longer parses", () => {
    expect(createConnectionSnapshot({ id: "c", hostUrl: "::bad::" }).apiBaseUrl).toBe("");
  });
});

describe("stripTerminalControl", () => {
  it("removes CSI colours, OSC titles/hyperlinks, section markers and control characters", () => {
    const raw =
      "section_start:1700000000:build_script[collapsed=true]\r\u001b[0K\u001b[32;1m$ npm test\u001b[0;m\n" +
      "\u001b]0;title\u0007\u001b]8;;http://x\u001b\\link\u001b]8;;\u001b\\ ok\u0000\u0008\n" +
      "section_end:1700000001:build_script\r\u001b[0K\n";
    expect(stripTerminalControl(raw)).toBe("$ npm test\nlink ok\n\n");
  });

  it("normalizes CRLF and keeps the last rewrite of a progress line", () => {
    expect(stripTerminalControl("a\r\nb\n")).toBe("a\nb\n");
    expect(stripTerminalControl("10%\r50%\r100%\ndone")).toBe("100%\ndone");
  });

  it("removes 8-bit CSI/OSC and DCS strings, and a lone ESC, but keeps tabs and unicode", () => {
    expect(stripTerminalControl("\u009b31mred\u009b0m \u001bPdevice\u001b\\x\u001b\ntab\there é ✓")).toBe(
      "red x\ntab\there é ✓",
    );
  });

  it("is not exponential on a long unterminated escape", () => {
    const started = Date.now();
    stripTerminalControl(`\u001b]${"x".repeat(200_000)}`);
    stripTerminalControl(`\u001b[${"1;".repeat(100_000)}`);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
