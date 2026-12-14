/**
 * Seeds the local GitLab CE of `docker-compose.yml` for the opt-in live suite (plan §12.4).
 *
 *   npx tsx scripts/gitlab-e2e/seed.mts [--runner]
 *
 * Writes the throwaway tokens and the ids of the seeded merge requests ONLY to `scripts/gitlab-e2e/.env.gitlab-e2e`
 * (mode 0600, git-ignored). Tokens are generated here, handed to `gitlab-rails runner` through the environment (never as
 * a literal in the Ruby snippet or in argv) and are never printed.
 *
 * The local fixture uses Docker and takes several minutes to initialize.
 * Deviation from the plan, on purpose: the two users and the group/project tree are created through the documented
 * admin REST API; only the four personal access tokens go through `gitlab-rails runner`, whose snippet is documented.
 */
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ENV_FILE = path.join(HERE, ".env.gitlab-e2e");
const CONTAINER = process.env.STRIDETERM_GITLAB_E2E_CONTAINER || "strideterm-gitlab-e2e";
const BASE = (process.env.STRIDETERM_GITLAB_E2E_URL || "http://127.0.0.1:8929").replace(/\/+$/, "");
const API = `${BASE}/api/v4`;
const WITH_RUNNER = process.argv.includes("--runner");

/* eslint-disable @typescript-eslint/no-explicit-any -- GitLab JSON */
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const log = (message: string) => console.log(`[gitlab-e2e] ${message}`);
const newToken = () => `e2e${randomBytes(24).toString("hex")}`;

async function dockerExec(args: string[], env: Record<string, string> = {}): Promise<string> {
  // `-e NAME` (no value) passes the variable from THIS process's environment, so no secret is in argv.
  const passthrough = Object.keys(env).flatMap((name) => ["-e", name]);
  const { stdout } = await exec("docker", ["exec", ...passthrough, CONTAINER, ...args], {
    env: { ...process.env, ...env },
    maxBuffer: 8 * 1024 * 1024,
  });
  return stdout;
}

async function waitUntilReady(): Promise<void> {
  log("waiting for GitLab (the first start takes several minutes)…");
  const deadline = Date.now() + 25 * 60_000;
  // `/-/readiness` answers only from localhost inside the container (monitoring_whitelist), so check the services with
  // gitlab-ctl and then wait for the unauthenticated sign-in page.
  for (;;) {
    if (Date.now() > deadline) throw new Error("GitLab did not become ready in 25 minutes");
    try {
      const status = await dockerExec(["gitlab-ctl", "status"]);
      if (!/^down:/m.test(status)) {
        const response = await fetch(`${BASE}/users/sign_in`, { redirect: "manual" });
        if (response.status === 200) return;
      }
    } catch {
      // container still starting
    }
    await sleep(10_000);
  }
}

/** Creates a PAT for `username` with the documented rails-runner snippet; the value comes from the environment. */
async function createPat(username: string, scopes: string[]): Promise<string> {
  const token = newToken();
  const ruby =
    `user = User.find_by_username(ENV.fetch('E2E_USERNAME')); ` +
    `pat = user.personal_access_tokens.create(scopes: ${JSON.stringify(scopes).replace(/"/g, "'")}, name: 'strideterm-e2e', expires_at: 30.days.from_now); ` +
    `pat.set_token(ENV.fetch('E2E_PAT')); pat.save!`;
  await dockerExec(["gitlab-rails", "runner", ruby], { E2E_USERNAME: username, E2E_PAT: token });
  return token;
}

/** A rails-runner-created PAT is usable only once GitLab's token cache sees it: poll until the API accepts it (plan §12.4). */
async function waitForToken(token: string): Promise<void> {
  const deadline = Date.now() + 2 * 60_000;
  for (;;) {
    try {
      const response = await fetch(`${API}/metadata`, { headers: { "PRIVATE-TOKEN": token } });
      if (response.status === 200) return;
    } catch {
      // not reachable yet
    }
    if (Date.now() > deadline) throw new Error("a freshly created token was not accepted by /metadata in 2 minutes");
    await sleep(2000);
  }
}

async function call(token: string, method: string, route: string, body?: unknown): Promise<any> {
  const response = await fetch(`${API}${route}`, {
    method,
    headers: { "PRIVATE-TOKEN": token, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${route} -> ${response.status}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

const CI = `workflow:
  rules:
    - if: $CI_PIPELINE_SOURCE == "merge_request_event"
stages: [build, test, deploy]
build:
  stage: build
  script: [echo building]
unit-pass:
  stage: test
  script: [echo ok]
unit-fail:
  stage: test
  script: ["echo failing; exit 1"]
lint-allowed:
  stage: test
  allow_failure: true
  script: ["echo allowed failure; exit 1"]
deploy-manual:
  stage: deploy
  when: manual
  script: [echo deploying]
`;
const ANSI_LOG_JOB = `ansi-log:
  stage: test
  script:
    - printf '\\033[31mred\\033[0m plain\\n'
cancel-me:
  stage: test
  when: manual
  allow_failure: true
  script: [sleep 60]
`;
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

async function main(): Promise<void> {
  await waitUntilReady();

  log("creating tokens (rails runner)…");
  // root exists on a fresh instance; the two e2e users are created through the admin API below, then get their PAT.
  const admin = await createPat("root", ["api", "create_runner"]);
  const userPassword = newToken();
  const makeUser = (username: string, name: string) =>
    call(admin, "POST", "/users", {
      username,
      name,
      email: `${username}@example.test`,
      password: userPassword,
      skip_confirmation: true,
    });
  const authorUser = await makeUser("e2e-author", "E2E Author");
  const reviewerUser = await makeUser("e2e-reviewer", "E2E Reviewer");
  const authorToken = await createPat("e2e-author", ["api", "read_repository", "write_repository"]);
  const reviewerToken = await createPat("e2e-reviewer", ["api", "read_repository", "write_repository"]);
  // A token without `api`: the live suite records whether /metadata still answers for it (plan §14).
  const readOnlyToken = await createPat("e2e-reviewer", ["read_repository"]);
  for (const token of [admin, authorToken, reviewerToken]) {
    await waitForToken(token);
  }

  log("creating group e2e/sub and project e2e/sub/app…");
  const group = await call(admin, "POST", "/groups", { name: "e2e", path: "e2e", visibility: "private" });
  const sub = await call(admin, "POST", "/groups", {
    name: "sub",
    path: "sub",
    parent_id: group.id,
    visibility: "private",
  });
  await call(admin, "POST", `/groups/${group.id}/members`, { user_id: authorUser.id, access_level: 40 });
  await call(admin, "POST", `/groups/${group.id}/members`, { user_id: reviewerUser.id, access_level: 30 });
  const project = await call(authorToken, "POST", "/projects", {
    name: "app",
    path: "app",
    namespace_id: sub.id,
    initialize_with_readme: true,
    default_branch: "main",
  });

  const commit = (
    token: string,
    projectId: number,
    branch: string,
    message: string,
    actions: unknown[],
    startBranch?: string,
  ) =>
    call(token, "POST", `/projects/${projectId}/repository/commits`, {
      branch,
      ...(startBranch ? { start_branch: startBranch } : {}),
      commit_message: message,
      actions,
    });
  const file = (action: string, file_path: string, content: string, extra: Record<string, unknown> = {}) => ({
    action,
    file_path,
    content,
    ...extra,
  });

  log("seeding the repository…");
  await commit(authorToken, project.id, "main", "Seed base files", [
    file("create", "src/a.ts", "line1\nold2\nline3\n"),
    file("update", "README.md", "a\r\nb\r\n"),
    file("create", "old/name.ts", "x\n"),
    file("create", "gone.ts", "a\nb\n"),
    file("create", "logo.png", PNG.toString("base64"), { encoding: "base64" }),
    file("create", ".gitlab-ci.yml", CI + ANSI_LOG_JOB),
  ]);

  const openMr = async (
    token: string,
    projectId: number,
    branch: string,
    title: string,
    extra: Record<string, unknown> = {},
  ) =>
    await call(token, "POST", `/projects/${projectId}/merge_requests`, {
      source_branch: branch,
      target_branch: "main",
      title,
      ...extra,
    });
  const branchMr = async (name: string, title: string, actions: unknown[], extra: Record<string, unknown> = {}) => {
    await commit(authorToken, project.id, `feature/${name}`, title, actions, "main");
    return (await openMr(authorToken, project.id, `feature/${name}`, title, extra)).iid as number;
  };
  const edit = (n: number) => [file("update", "src/a.ts", `line1\nnew${n}\nadded${n}\nline3\n`)];

  const mr: Record<string, number> = {};
  mr.normal = await branchMr("normal", "Normal change", edit(1), { reviewer_ids: [reviewerUser.id] });
  mr.draft = await branchMr("draft", "Draft: work in progress", edit(2));
  mr.rename = await branchMr("rename", "Rename, delete, binary and CRLF", [
    file("move", "new/name.ts", "y\n", { previous_path: "old/name.ts" }),
    file("delete", "gone.ts", ""),
    file("update", "logo.png", Buffer.concat([PNG, Buffer.from([0])]).toString("base64"), { encoding: "base64" }),
    file("update", "README.md", "a\r\nc\r\n"),
  ]);
  // One MR per destructive case, so the live suite's cases do not depend on each other.
  for (const name of ["approve", "merge", "automerge", "close", "rebase", "draft-toggle", "actions"]) {
    mr[name] = await branchMr(name, `Seeded for ${name}`, [file("create", `cases/${name}.txt`, `${name}\n`)]);
  }
  // Conflict: branch from main, then change the same line on main.
  mr.conflict = await branchMr("conflict", "Conflicting change", edit(3));
  await commit(authorToken, project.id, "main", "Conflicting change on main", [
    file("update", "src/a.ts", "line1\nmain2\nline3\n"),
  ]);

  log("forking as the reviewer…");
  const fork = await call(reviewerToken, "POST", `/projects/${project.id}/fork`, {
    name: "app-fork",
    path: "app-fork",
  });
  for (let attempt = 0; attempt < 60; attempt++) {
    const state = await call(reviewerToken, "GET", `/projects/${fork.id}`);
    if (state.import_status === "finished" || state.import_status === "none") break;
    await sleep(3000);
  }
  await commit(
    reviewerToken,
    fork.id,
    "fork-change",
    "Change from the fork",
    [file("create", "from-fork.txt", "fork\n")],
    "main",
  );
  mr.fork = (
    await openMr(reviewerToken, fork.id, "fork-change", "Change from a fork", { target_project_id: project.id })
  ).iid;

  log("adding discussions to the normal MR…");
  const normal = await call(authorToken, "GET", `/projects/${project.id}/merge_requests/${mr.normal}`);
  await call(reviewerToken, "POST", `/projects/${project.id}/merge_requests/${mr.normal}/discussions`, {
    body: "General remark (overview).",
  });
  if (normal.diff_refs?.head_sha) {
    await call(reviewerToken, "POST", `/projects/${project.id}/merge_requests/${mr.normal}/discussions`, {
      body: "Inline remark on an added line.",
      position: {
        position_type: "text",
        base_sha: normal.diff_refs.base_sha,
        start_sha: normal.diff_refs.start_sha,
        head_sha: normal.diff_refs.head_sha,
        old_path: "src/a.ts",
        new_path: "src/a.ts",
        new_line: 2,
      },
    });
  } else log("diff_refs are not ready yet: the inline discussion was skipped (the live suite creates its own)");

  const manifest = {
    groupId: group.id,
    projectId: project.id,
    forkProjectId: fork.id,
    projectPath: "e2e/sub/app",
    mr,
    authorId: authorUser.id,
    reviewerId: reviewerUser.id,
  };
  const lines = [
    `STRIDETERM_GITLAB_E2E=1`,
    `STRIDETERM_GITLAB_E2E_RUNNER=${WITH_RUNNER ? 1 : 0}`,
    `STRIDETERM_GITLAB_E2E_URL=${BASE}`,
    `STRIDETERM_GITLAB_E2E_AUTHOR_TOKEN=${authorToken}`,
    `STRIDETERM_GITLAB_E2E_REVIEWER_TOKEN=${reviewerToken}`,
    `STRIDETERM_GITLAB_E2E_READONLY_TOKEN=${readOnlyToken}`,
    `STRIDETERM_GITLAB_E2E_ADMIN_TOKEN=${admin}`,
    `STRIDETERM_GITLAB_E2E_MANIFEST='${JSON.stringify(manifest)}'`,
    "",
  ];

  if (WITH_RUNNER) {
    log("registering a project runner…");
    const created = await call(admin, "POST", "/user/runners", {
      runner_type: "project_type",
      project_id: project.id,
      description: "strideterm-e2e",
      run_untagged: true,
    });
    await exec("docker", [
      "compose",
      "-f",
      path.join(HERE, "docker-compose.yml"),
      "--profile",
      "runner",
      "up",
      "-d",
      "runner",
    ]);
    await exec(
      "docker",
      [
        "exec",
        "-e",
        "RUNNER_TOKEN",
        "strideterm-gitlab-e2e-runner",
        "sh",
        "-c",
        'gitlab-runner register --non-interactive --url http://strideterm-gitlab-e2e:8929 --clone-url http://strideterm-gitlab-e2e:8929 --token "$RUNNER_TOKEN" --executor shell',
      ],
      { env: { ...process.env, RUNNER_TOKEN: String(created.token) } },
    );
    // Fixture pushes and merge requests also enqueue pipelines. Let the disposable runner
    // process several jobs so runner-backed assertions do not wait behind the entire seed.
    await exec("docker", [
      "exec",
      "strideterm-gitlab-e2e-runner",
      "sed",
      "-i",
      "-e",
      "s/^concurrent = 1$/concurrent = 4/",
      "-e",
      "s/^check_interval = 0$/check_interval = 1/",
      "/etc/gitlab-runner/config.toml",
    ]);
  }

  writeFileSync(ENV_FILE, lines.join("\n"), { mode: 0o600 });
  chmodSync(ENV_FILE, 0o600);
  log(`done. Tokens and ids are in ${path.relative(process.cwd(), ENV_FILE)} (git-ignored). Load them with:`);
  log(`  set -a; . ${path.relative(process.cwd(), ENV_FILE)}; set +a`);
}

main().catch((error) => {
  // Never print a token: the messages above carry only routes and status codes.
  console.error(`[gitlab-e2e] failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
